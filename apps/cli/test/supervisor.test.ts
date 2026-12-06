import { describe, expect, it } from "vitest";
import { Supervisor, type ServiceSpec } from "../src/supervisor.js";

const node = process.execPath;
const spec = (name: string, script: string, color: ServiceSpec["color"] = "cyan"): ServiceSpec => ({ name, command: node, args: ["-e", script], env: {}, cwd: process.cwd(), color });
const until = async (fn: () => boolean, ms = 15_000): Promise<void> => {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error("Zeitüberschreitung im Test");
    await new Promise((r) => setTimeout(r, 25));
  }
};

function make(graceMs = 5000) {
  const lines: string[] = [];
  return { lines, sup: new Supervisor({ write: (l) => lines.push(l), colored: false, labelWidth: 6, graceMs }) };
}

describe("Supervisor", () => {
  it("startet mehrere Prozesse mit gemeinsamer, gekennzeichneter Ausgabe (stdout und stderr); Beenden auf Wunsch gibt 0", async () => {
    const { lines, sup } = make();
    sup.launch(spec("server", "console.log('hallo vom server'); console.error('fehler vom server'); setInterval(() => {}, 1000)"));
    sup.launch(spec("web", "console.log('hallo vom web'); setInterval(() => {}, 1000)", "green"));
    await until(() => lines.some((l) => l.includes("hallo vom server")) && lines.some((l) => l.includes("hallo vom web")) && lines.some((l) => l.includes("fehler vom server")));
    expect(lines).toContain("[server] hallo vom server");
    expect(lines).toContain("[server] fehler vom server");
    expect(lines).toContain("[web]    hallo vom web");
    expect(sup.isRunning("server")).toBe(true);
    await sup.stop("term");
    expect(await sup.wait()).toBe(0);
    expect(sup.isRunning("server")).toBe(false);
  });

  it("stirbt ein Dienst unerwartet, werden alle anderen gestoppt und der Exitcode ist 1", async () => {
    const { lines, sup } = make();
    sup.launch(spec("server", "setInterval(() => {}, 1000)"));
    sup.launch(spec("worker", "console.log('fertig'); process.exit(3)", "magenta"));
    expect(await sup.wait()).toBe(1);
    expect(lines.some((l) => l.includes("worker wurde unerwartet beendet (Code 3)"))).toBe(true);
    expect(sup.isRunning("server")).toBe(false);
  });

  it("eine unvollständige letzte Zeile wird beim Ende noch geschrieben", async () => {
    const { lines, sup } = make();
    sup.launch(spec("web", "process.stdout.write('ohne Zeilenende')"));
    await sup.wait();
    expect(lines).toContain("[web]    ohne Zeilenende");
  });

  it("ein Dienst, der nicht reagiert, wird nach der Frist hart beendet", async () => {
    const { lines, sup } = make(400);
    sup.launch(spec("worker", "process.on('SIGINT', () => {}); process.on('SIGTERM', () => {}); console.log('bereit'); setInterval(() => {}, 1000)", "magenta"));
    await until(() => lines.some((l) => l.includes("bereit")));
    await sup.stop("term");
    expect(await sup.wait()).toBe(0);
    expect(lines.some((l) => l.includes("worker reagiert nicht"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("Linux/macOS: SIGINT erreicht die Dienste, sie räumen auf, bevor der Starter endet", async () => {
    const { lines, sup } = make();
    sup.launch(spec("worker", "process.on('SIGINT', () => { console.log('Sandboxes entfernt'); process.exit(0); }); console.log('bereit'); setInterval(() => {}, 1000)", "magenta"));
    await until(() => lines.some((l) => l.includes("bereit")));
    await sup.stop("term");
    expect(await sup.wait()).toBe(0);
    expect(lines.some((l) => l.includes("Sandboxes entfernt"))).toBe(true);
    expect(lines.some((l) => l.includes("reagiert nicht"))).toBe(false);
  });

  it("ein Prozess, der sich nicht starten lässt, ist ein unerwartetes Ende", async () => {
    const { lines, sup } = make();
    sup.launch({ name: "web", command: "gibt-es-nicht-quine", args: [], env: {}, cwd: process.cwd(), color: "green" });
    expect(await sup.wait()).toBe(1);
    expect(lines.some((l) => l.includes("konnte nicht gestartet werden"))).toBe(true);
  });

  it("stop ist wiederholbar und ohne Dienste harmlos", async () => {
    const { sup } = make();
    await sup.stop("term");
    await sup.stop("term");
    expect(await sup.wait()).toBe(0);
  });
});
