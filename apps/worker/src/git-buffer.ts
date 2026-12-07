import { execFile } from "node:child_process";

export interface BufferResult {
  code: number;
  stdout: Buffer;
  stderr: string;
  /** Die Ausgabe hat `maxBuffer` überschritten */
  overflow: boolean;
}

/** Wie `GitRunner`, aber mit Byte-genauer Ausgabe (Binärdaten im Patch dürfen nicht über UTF-8 laufen). */
export type GitBufferRunner = (args: readonly string[], options: { cwd: string; env: Record<string, string>; timeoutMs: number; maxBuffer: number }) => Promise<BufferResult>;

export const runGitBuffer: GitBufferRunner = (args, { cwd, env, timeoutMs, maxBuffer }) =>
  new Promise((resolve) => {
    execFile("git", [...args], { cwd, env: env as NodeJS.ProcessEnv, timeout: timeoutMs, windowsHide: true, maxBuffer, encoding: "buffer" }, (error, stdout, stderr) => {
      if (error === null) return resolve({ code: 0, stdout, stderr: stderr.toString("utf8"), overflow: false });
      const e = error as { code?: unknown; killed?: boolean };
      const overflow = e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      const code = typeof e.code === "number" ? e.code : e.killed === true ? 124 : 127;
      resolve({ code, stdout: overflow ? Buffer.alloc(0) : stdout, stderr: stderr.length > 0 ? stderr.toString("utf8") : error.message, overflow });
    });
  });
