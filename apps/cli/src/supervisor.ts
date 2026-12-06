import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { LinePrefixer, paint, type Color } from "./output.js";

export interface ServiceSpec {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  color: Color;
}

export interface SupervisorOptions {
  /** Schreibt eine fertige Zeile (mit Zeilenende wird sie ausgegeben) */
  write: (line: string) => void;
  colored: boolean;
  /** Breite der Kennzeichnung (längster Dienstname) */
  labelWidth?: number;
  /** Wie lange Prozesse nach dem Beenden-Wunsch Zeit zum Aufräumen haben (Standard 45 s: Der Worker räumt Sandboxes auf) */
  graceMs?: number;
}

interface Running {
  spec: ServiceSpec;
  child: ChildProcess;
  out: LinePrefixer;
  err: LinePrefixer;
  exited: Promise<number | null>;
  done: boolean;
}

const WINDOWS = process.platform === "win32";

/** Beendet einen Prozess samt Kindprozessen hart. */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (WINDOWS) spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
  else child.kill("SIGKILL");
}

/**
 * Startet Dienste als eigene Prozesse mit gemeinsamer, farbig gekennzeichneter Ausgabe und beendet sie zusammen.
 *
 * Beenden: Strg+C geht im Terminal an alle Prozesse der Konsole (auch unter Windows); sie räumen selbst auf (Server und
 * Web-UI schließen ihre Ports, der Worker bricht Läufe ab und entfernt Sandboxes). Der Starter wartet bis zum Ende, danach
 * erzwingt er es. Auf anderen Wegen (SIGTERM, ein Dienst stirbt) schickt er unter Linux/macOS selbst SIGINT; unter Windows gibt
 * es kein sanftes Signal ohne Konsole, dort wird nach kurzer Frist hart beendet (der Worker entfernt übrig gebliebene Sandboxes
 * beim nächsten Start).
 */
export class Supervisor {
  private readonly running = new Map<string, Running>();
  private stopping = false;
  private failed = false;
  private resolveAll: (code: number) => void = () => undefined;
  private readonly all = new Promise<number>((resolve) => (this.resolveAll = resolve));

  constructor(private readonly options: SupervisorOptions) {}

  private line(text: string): void {
    this.options.write(text);
  }

  /** Eigene Meldungen des Starters, gekennzeichnet wie ein Dienst. */
  note(text: string, color: Color = "yellow"): void {
    const label = `[quine]`.padEnd((this.options.labelWidth ?? 6) + 2);
    this.line(`${paint(label, color, this.options.colored)} ${text}`);
  }

  /** PIDs der gestarteten, noch nicht beendeten Dienste (für die PID-Datei). */
  pids(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [name, r] of this.running) if (!r.done && r.child.pid !== undefined) out[name] = r.child.pid;
    return out;
  }

  launch(spec: ServiceSpec): void {
    const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: { ...process.env, ...spec.env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const width = this.options.labelWidth ?? 6;
    const out = new LinePrefixer(spec.name, spec.color, (l) => this.line(l), this.options.colored, width);
    const err = new LinePrefixer(spec.name, spec.color, (l) => this.line(l), this.options.colored, width);
    child.stdout?.on("data", (d: Buffer) => out.push(d));
    child.stderr?.on("data", (d: Buffer) => err.push(d));
    const entry: Running = {
      spec,
      child,
      out,
      err,
      done: false,
      exited: new Promise((resolve) => {
        child.once("error", (error) => {
          this.line(`${paint(`[${spec.name}]`.padEnd(width + 2), "red", this.options.colored)} konnte nicht gestartet werden: ${error.message}`);
          resolve(null);
        });
        child.once("exit", (code) => resolve(code));
      }),
    };
    this.running.set(spec.name, entry);
    void entry.exited.then((code) => {
      entry.done = true;
      out.flush();
      err.flush();
      if (!this.stopping) {
        this.failed = true;
        this.note(`${spec.name} wurde unerwartet beendet (Code ${code ?? "?"}); die anderen Dienste werden gestoppt.`, "red");
        void this.stop("exit");
      }
      if ([...this.running.values()].every((r) => r.done)) this.resolveAll(this.failed ? 1 : 0);
    });
  }

  isRunning(name: string): boolean {
    const r = this.running.get(name);
    return r !== undefined && !r.done;
  }

  /**
   * Beendet alle Dienste. `reason`: "signal" (Strg+C: die Konsole hat die Signale schon verteilt), "term" oder "exit".
   */
  async stop(reason: "signal" | "term" | "exit"): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    const pending = [...this.running.values()].filter((r) => !r.done);
    if (pending.length === 0) return this.resolveAll(this.failed ? 1 : 0);
    this.note(`Beenden: ${pending.map((r) => r.spec.name).join(", ")} räumen auf …`);
    const graceMs = this.options.graceMs ?? 45_000;
    if (!WINDOWS) for (const r of pending) r.child.kill("SIGINT");
    // Windows: Bei Strg+C haben die Prozesse das Signal von der Konsole; sonst gibt es kein sanftes Signal, also kurze Frist.
    const wait = WINDOWS && reason !== "signal" ? Math.min(graceMs, 1500) : graceMs;
    const timer = setTimeout(() => {
      for (const r of pending) {
        if (!r.done) {
          this.note(`${r.spec.name} reagiert nicht: wird beendet`, "red");
          killTree(r.child);
        }
      }
    }, wait);
    await Promise.all(pending.map((r) => r.exited));
    clearTimeout(timer);
  }

  /** Wartet, bis alle Prozesse beendet sind: 0, wenn auf Wunsch beendet wurde, 1 nach einem unerwarteten Ende. */
  wait(): Promise<number> {
    return this.all;
  }
}
