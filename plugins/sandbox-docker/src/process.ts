import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import type { Readable, Writable } from "node:stream";
import type { SpawnedProcess } from "@quine/plugin-sdk";

/** Was ein gestarteter Kindprozess können muss (`ChildProcess` mit Pipes erfüllt das; Tests setzen einen Fake ein). */
export interface ChildLike extends EventEmitter {
  stdout: Readable;
  stderr: Readable;
  stdin: Writable;
  kill(signal?: NodeJS.Signals): boolean;
}

/** Startet ein Programm mit Pipes für stdin, stdout und stderr (ohne Shell). */
export type StreamRunner = (file: string, args: readonly string[], options: { env?: Record<string, string> }) => ChildLike;

export const nodeStreamRunner: StreamRunner = (file, args, options) => {
  const child = spawn(file, [...args], {
    env: { ...process.env, ...options.env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  return child as unknown as ChildLike;
};

/** stderr bleibt auf die letzten 64 KiB begrenzt (Vertrag von `SpawnedProcess.stderr`). */
export const STDERR_LIMIT = 64 * 1024;
/** Eine einzelne Zeile darf höchstens so lang werden; der Rest wird verworfen. */
export const MAX_LINE_CHARS = 16 * 1024 * 1024;
const TRUNCATED_LINE = " […gekürzt]";

export interface ProcessHooks {
  /** Beendet den Prozess im Container (der Docker-Client allein täte das nicht). `TERM` oder `KILL`. */
  killInside(signal: "TERM" | "KILL"): Promise<void>;
  /** Nach dieser Zeit ohne Ende wird der Docker-Client hart beendet und das Ergebnis ist 124; `undefined` = nie. */
  backstopMs?: number | undefined;
  /** Wartezeit zwischen SIGTERM und SIGKILL (Standard 5 s). */
  killGraceMs?: number | undefined;
}

const exitCode = (code: number | null, signal: NodeJS.Signals | null): number => {
  if (code !== null) return code;
  return signal === "SIGKILL" ? 137 : signal === "SIGTERM" ? 143 : 1;
};

/** Macht aus einem Kindprozess einen `SpawnedProcess`: Zeilen fortlaufend, stderr begrenzt, `wait` und `kill`. */
export function wrapProcess(child: ChildLike, stdin: string | undefined, hooks: ProcessHooks): SpawnedProcess {
  // ---- stdout zeilenweise
  const queue: string[] = [];
  let waiter: (() => void) | undefined;
  let finished = false;
  const wake = (): void => {
    const w = waiter;
    waiter = undefined;
    w?.();
  };
  const decoder = new StringDecoder("utf8");
  let partial = "";
  let cut = false;
  const push = (line: string): void => {
    queue.push(line.endsWith("\r") ? line.slice(0, -1) : line);
    wake();
  };
  child.stdout.on("data", (chunk: Buffer) => {
    partial += decoder.write(chunk);
    let nl = partial.indexOf("\n");
    while (nl >= 0) {
      push(cut ? partial.slice(0, nl) + TRUNCATED_LINE : partial.slice(0, nl));
      partial = partial.slice(nl + 1);
      cut = false;
      nl = partial.indexOf("\n");
    }
    if (partial.length > MAX_LINE_CHARS) {
      partial = partial.slice(0, MAX_LINE_CHARS);
      cut = true;
    }
  });
  const flush = (): void => {
    partial += decoder.end();
    if (partial !== "") push(cut ? partial + TRUNCATED_LINE : partial);
    partial = "";
    finished = true;
    wake();
  };

  // ---- stderr: nur die letzten 64 KiB
  let tail: Buffer = Buffer.alloc(0);
  child.stderr.on("data", (chunk: Buffer) => {
    tail = Buffer.concat([tail, chunk]);
    if (tail.length > STDERR_LIMIT) tail = tail.subarray(tail.length - STDERR_LIMIT);
  });
  let extraStderr = "";
  const stderrText = (): string => {
    let start = 0;
    // Nicht mitten in einem UTF-8-Zeichen anfangen, wenn vorne abgeschnitten wurde.
    while (tail.length >= STDERR_LIMIT && start < 4 && ((tail[start] ?? 0) & 0xc0) === 0x80) start += 1;
    return extraStderr + tail.subarray(start).toString("utf8");
  };

  // ---- Ende
  let exited = false;
  let timedOut = false;
  let settle!: (r: { code: number }) => void;
  const done = new Promise<{ code: number }>((resolve) => (settle = resolve));
  let backstop: NodeJS.Timeout | undefined;
  const finish = (code: number): void => {
    if (exited) return;
    exited = true;
    if (backstop) clearTimeout(backstop);
    flush();
    settle({ code: timedOut ? 124 : code });
  };
  child.on("close", (code: number | null, signal: NodeJS.Signals | null) => finish(exitCode(code, signal)));
  child.on("error", (error: NodeJS.ErrnoException) => {
    extraStderr += error.code === "ENOENT" ? "Programm nicht gefunden: docker\n" : `${error.message}\n`;
    finish(127);
  });
  if (hooks.backstopMs !== undefined) {
    backstop = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      // Falls der Client sich nicht beenden lässt, trotzdem melden.
      setTimeout(() => finish(124), 1_000).unref();
    }, hooks.backstopMs);
    backstop.unref();
  }

  // ---- stdin: schreiben, dann schließen (Prozess sieht EOF)
  child.stdin.on("error", () => undefined); // Prozess ist schon beendet
  if (stdin !== undefined && stdin !== "") child.stdin.end(stdin, "utf8");
  else child.stdin.end();

  async function* lines(): AsyncGenerator<string> {
    for (;;) {
      const next = queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (finished) return;
      await new Promise<void>((resolve) => (waiter = resolve));
    }
  }

  let killing: Promise<void> | undefined;
  const kill = (): Promise<void> => {
    if (exited) return Promise.resolve();
    killing ??= (async () => {
      const grace = hooks.killGraceMs ?? 5_000;
      await hooks.killInside("TERM").catch(() => undefined);
      if (await waitFor(done, grace)) return;
      await hooks.killInside("KILL").catch(() => undefined);
      if (await waitFor(done, 1_000)) return;
      child.kill("SIGKILL"); // der Docker-Client; spätestens jetzt ist der Lauf für den Aufrufer zu Ende
      await waitFor(done, 2_000);
    })();
    return killing;
  };

  return { lines: lines(), stderr: stderrText, wait: () => done, kill };
}

/** `true`, wenn `p` innerhalb von `ms` fertig wurde. */
async function waitFor(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([p.then(() => true as const), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
