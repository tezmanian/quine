import { spawn } from "node:child_process";

export interface RunOptions {
  /** Nach dieser Zeit wird der Prozess beendet; `timedOut` ist dann `true`. */
  timeoutMs?: number;
  cwd?: string;
  /** Zusätzliche Umgebungsvariablen; `undefined` entfernt eine Variable. */
  env?: Record<string, string | undefined>;
  /** Obergrenze je Ausgabestrom (stdout, stderr); Überschuss wird verworfen, am Ende steht ein Hinweis. */
  maxOutputBytes?: number;
}

export interface RunResult {
  /** Exitcode; 127, wenn das Programm nicht gestartet werden konnte; 124 bei Zeitüberschreitung */
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Führt ein Programm aus (ohne Shell). Wird in Tests durch einen Fake ersetzt. */
export type CommandRunner = (file: string, args: readonly string[], options?: RunOptions) => Promise<RunResult>;

const DEFAULT_MAX_OUTPUT = 10 * 1024 * 1024;
const TRUNCATED = "\n[… Ausgabe gekürzt]";

export const spawnRunner: CommandRunner = (file, args, options = {}) =>
  new Promise<RunResult>((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const [key, value] of Object.entries(options.env ?? {})) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    const limit = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
    let child;
    try {
      child = spawn(file, [...args], { cwd: options.cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      resolve({ code: 127, stdout: "", stderr: `${file} konnte nicht gestartet werden: ${(error as Error).message}`, timedOut: false });
      return;
    }

    const streams = { stdout: { chunks: [] as Buffer[], bytes: 0, cut: false }, stderr: { chunks: [] as Buffer[], bytes: 0, cut: false } };
    const collect = (name: "stdout" | "stderr") => (chunk: Buffer) => {
      const s = streams[name];
      if (s.bytes >= limit) {
        s.cut = true;
        return;
      }
      const room = limit - s.bytes;
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      if (part.length < chunk.length) s.cut = true;
      s.chunks.push(part);
      s.bytes += part.length;
    };
    child.stdout.on("data", collect("stdout"));
    child.stderr.on("data", collect("stderr"));

    let timedOut = false;
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, options.timeoutMs);

    const text = (name: "stdout" | "stderr"): string => {
      const s = streams[name];
      return Buffer.concat(s.chunks).toString("utf8") + (s.cut ? TRUNCATED : "");
    };
    let done = false;
    const finish = (result: RunResult): void => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    child.on("error", (error: NodeJS.ErrnoException) => {
      const reason = error.code === "ENOENT" ? `Programm nicht gefunden: ${file}` : error.message;
      finish({ code: 127, stdout: text("stdout"), stderr: reason, timedOut: false });
    });
    child.on("close", (code, signal) => {
      finish({ code: timedOut ? 124 : (code ?? (signal ? 128 : 1)), stdout: text("stdout"), stderr: text("stderr"), timedOut });
    });
  });
