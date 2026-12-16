import type { Logger } from "@quine/plugin-sdk";
import { SlackError, type SlackClient } from "./client.js";

/**
 * Socket Mode von Slack: Die App öffnet selbst eine WebSocket-Verbindung (Adresse aus `apps.connections.open`), Slack schickt darüber
 * Umschläge (`events_api`, `slash_commands`, `interactive`, `disconnect`). Ein Umschlag gilt erst als zugestellt, wenn die App seine
 * `envelope_id` zurückschickt; das geschieht hier erst, nachdem der Empfänger den Umschlag ohne Fehler verarbeitet hat (sonst stellt Slack
 * ihn erneut zu).
 */

/** Das Nötigste eines WebSocket (die globale `WebSocket` aus Node und ein Fälschung in Tests erfüllen es) */
export interface SocketLike {
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: { data?: unknown }) => void): void;
  send(data: string): void;
  close(): void;
}

export type SocketFactory = (url: string) => SocketLike;

export const defaultSocketFactory: SocketFactory = (url) => new WebSocket(url) as unknown as SocketLike;

export interface Envelope {
  envelope_id?: string;
  type: string;
  payload?: unknown;
  reason?: string;
}

/** Verarbeitet einen Umschlag; wirft bei einem Fehler (dann wird nicht bestätigt) */
export type EnvelopeHandler = (envelope: Envelope & { envelope_id: string }) => Promise<void>;

export interface SocketModeDeps {
  client: SlackClient;
  log: Logger;
  onEnvelope: EnvelopeHandler;
  signal: AbortSignal;
  factory: SocketFactory;
  /** Wartet `ms` Millisekunden oder bis `signal` abbricht */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  maxBackoffSeconds: number;
  /** Frist für `hello` nach dem Öffnen (Millisekunden) */
  helloTimeoutMs?: number;
  /** Frist ohne jede Nachricht von Slack, nach der die Verbindung als tot gilt und neu aufgebaut wird (Millisekunden) */
  idleTimeoutMs?: number;
  /** Startet einen Zeitgeber und liefert eine Funktion, die ihn abbricht (Tests ersetzen es) */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

const defaultTimer = (fn: () => void, ms: number): (() => void) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

function parseEnvelope(data: unknown): Envelope | undefined {
  if (typeof data !== "string") return undefined;
  try {
    const v: unknown = JSON.parse(data);
    if (typeof v !== "object" || v === null || typeof (v as Record<string, unknown>)["type"] !== "string") return undefined;
    return v as Envelope;
  } catch {
    return undefined;
  }
}

/** Pause nach dem n-ten Fehler in Folge: 1, 2, 4 … Sekunden bis `maxBackoffSeconds`; bei Ratenbegrenzung die Angabe von Slack. */
export function backoffMs(error: unknown, failures: number, maxBackoffSeconds: number): number {
  const max = maxBackoffSeconds * 1000;
  if (error instanceof SlackError && error.retryAfter !== undefined) return Math.min(max, Math.max(1, error.retryAfter) * 1000);
  if (error instanceof SlackError && error.fatal) return max;
  return Math.min(max, 1000 * 2 ** Math.max(0, failures - 1));
}

type Outcome = { kind: "disconnect" } | { kind: "closed"; hello: boolean } | { kind: "aborted" };

/** Eine Verbindung: läuft, bis sie endet (Slack bittet um Wechsel, Verbindung bricht ab, Abbruch). */
async function connectOnce(deps: SocketModeDeps, url: string): Promise<Outcome> {
  const { signal } = deps;
  const timer = deps.setTimer ?? defaultTimer;
  return new Promise<Outcome>((resolve) => {
    const socket = deps.factory(url);
    let hello = false;
    let finished = false;
    let queue: Promise<void> = Promise.resolve();
    const cancelHello = timer(() => {
      if (!hello) {
        deps.log.warn("Slack: keine Begrüßung (hello) der Verbindung, sie wird neu aufgebaut");
        finish({ kind: "closed", hello: false });
      }
    }, deps.helloTimeoutMs ?? 30_000);
    // Überwachung: Eine halboffene Verbindung (kein close, kein error) liefert nichts mehr. Kommt nach dem hello lange keine Nachricht,
    // wird ohne Pause neu verbunden (die Verbindung war ja gut).
    let cancelIdle: () => void = () => undefined;
    const armIdle = (): void => {
      cancelIdle();
      cancelIdle = timer(() => {
        deps.log.warn("Slack: lange keine Nachricht von der Verbindung, sie wird neu aufgebaut");
        finish({ kind: "disconnect" });
      }, deps.idleTimeoutMs ?? 300_000);
    };
    const onAbort = (): void => finish({ kind: "aborted" });
    function finish(outcome: Outcome): void {
      if (finished) return;
      finished = true;
      cancelHello();
      cancelIdle();
      signal.removeEventListener("abort", onAbort);
      try {
        socket.close();
      } catch {
        // schon geschlossen
      }
      resolve(outcome);
    }
    if (signal.aborted) return finish({ kind: "aborted" });
    signal.addEventListener("abort", onAbort);

    socket.addEventListener("message", (event) => {
      if (!finished && hello) armIdle();
      const envelope = parseEnvelope(event.data);
      if (envelope === undefined) return;
      if (envelope.type === "hello") {
        hello = true;
        cancelHello();
        armIdle();
        return;
      }
      if (envelope.type === "disconnect") {
        deps.log.info(`Slack: Verbindungswechsel (${typeof envelope.reason === "string" ? envelope.reason.slice(0, 40) : "disconnect"})`);
        // Was noch in Arbeit ist, wird fertig verarbeitet, aber nicht mehr bestätigt (die Verbindung ist weg); Slack stellt es erneut zu.
        return finish({ kind: "disconnect" });
      }
      const id = envelope.envelope_id;
      if (typeof id !== "string" || id === "") return;
      queue = queue.then(async () => {
        if (finished) return;
        try {
          await deps.onEnvelope({ ...envelope, envelope_id: id });
        } catch (error) {
          // Nicht bestätigen: Slack stellt den Umschlag nach kurzer Zeit erneut zu.
          deps.log.warn(`Slack: Umschlag ${envelope.type} nicht verarbeitet, keine Bestätigung: ${await deps.client.clean(error instanceof Error ? error.message : String(error))}`);
          return;
        }
        if (finished) return;
        try {
          socket.send(JSON.stringify({ envelope_id: id }));
        } catch {
          // Verbindung weg: Slack stellt erneut zu
        }
      });
    });
    socket.addEventListener("close", () => finish({ kind: "closed", hello }));
    socket.addEventListener("error", () => finish({ kind: "closed", hello }));
  });
}

/** Hält die Verbindung, bis `deps.signal` abbricht; Fehler führen zu einer neuen Verbindung nach einer Pause (1, 2, 4 … s). */
export async function runSocketMode(deps: SocketModeDeps): Promise<void> {
  const { signal } = deps;
  let failures = 0;
  let fatalLogged = false;
  while (!signal.aborted) {
    let wait = 0;
    try {
      const url = await deps.client.openConnection(signal);
      const outcome = await connectOnce(deps, url);
      if (outcome.kind === "aborted") return;
      if (outcome.kind === "disconnect") {
        failures = 0;
        fatalLogged = false;
        continue; // Slack hat um den Wechsel gebeten: sofort neu verbinden
      }
      failures = outcome.hello ? 1 : failures + 1;
      wait = backoffMs(undefined, failures, deps.maxBackoffSeconds);
      deps.log.warn(`Slack: Verbindung beendet; nächster Versuch in ${Math.round(wait / 1000)} s`);
    } catch (error) {
      if (signal.aborted) return;
      failures++;
      wait = backoffMs(error, failures, deps.maxBackoffSeconds);
      const text = error instanceof SlackError ? error.message : await deps.client.clean(error instanceof Error ? error.message : String(error));
      if (error instanceof SlackError && error.fatal) {
        if (!fatalLogged) deps.log.error(`${text}; nächster Versuch in ${Math.round(wait / 1000)} s`);
        fatalLogged = true;
      } else {
        deps.log.warn(`${text}; nächster Versuch in ${Math.round(wait / 1000)} s`);
      }
    }
    await deps.sleep(wait, signal);
  }
}
