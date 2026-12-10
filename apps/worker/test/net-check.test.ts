import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Logger, SandboxProvider } from "@quine/plugin-sdk";
import { classify, hostCovered, runNetSelfTest, PROBE_SCRIPT } from "../src/net-check.js";
import { tempDir } from "./stack.js";

const log: Logger = { debug() {}, info() {}, warn() {}, error() {} };

type Probe = { host: string; status: number; text: string };

function fakeSandbox(opts: { probe?: (hosts: string[]) => Probe[]; hang?: boolean; createFails?: boolean; code?: number } = {}) {
  const calls = { create: [] as Record<string, unknown>[], exec: [] as string[][], destroyed: [] as string[] };
  const sandbox = {
    id: "fake",
    async create(input: Record<string, unknown>) {
      calls.create.push(input);
      if (opts.createFails) throw new Error("docker nicht erreichbar");
      return {
        id: "sb-1",
        path: "/work",
        async exec(cmd: string[]) {
          calls.exec.push(cmd);
          if (opts.hang) return new Promise<never>(() => {});
          const hosts = JSON.parse(cmd[3] as string) as string[];
          return { code: opts.code ?? 0, stdout: JSON.stringify((opts.probe ?? ((h) => h.map((host) => ({ host, status: 200, text: "" }))))(hosts)), stderr: "" };
        },
      };
    },
    async destroy(id: string) {
      calls.destroyed.push(id);
    },
  };
  return { sandbox: sandbox as unknown as SandboxProvider, calls };
}

const run = (sandbox: SandboxProvider, networkAllow: string[], timeoutMs?: number) =>
  runNetSelfTest({ sandbox, networkAllow, probeDir: tempDir(), log, ...(timeoutMs ? { timeoutMs } : {}) });

describe("runNetSelfTest", () => {
  it("alle Hosts erreichbar", async () => {
    const { sandbox, calls } = fakeSandbox();
    const r = await run(sandbox, ["registry.npmjs.org", "api.github.com"]);
    expect(r.ok).toBe(true);
    expect(r.npmAllowed).toBe(true);
    expect(r.hosts).toEqual([{ host: "registry.npmjs.org", ok: true }, { host: "api.github.com", ok: true }]);
    expect(Date.parse(r.checkedAt)).not.toBeNaN();
    expect(calls.destroyed).toEqual(["sb-1"]);
  });

  it("ein Host mit 403 und Grund des Proxys", async () => {
    const { sandbox } = fakeSandbox({
      probe: (hosts) => hosts.map((host) => (host === "registry.npmjs.org" ? { host, status: 403, text: "Quine-Egress: Zieladresse nicht öffentlich" } : host === "x.example.com" ? { host, status: 403, text: "Quine-Egress: Host nicht freigegeben" } : { host, status: 200, text: "" })),
    });
    const r = await run(sandbox, ["registry.npmjs.org", "api.github.com", "x.example.com"]);
    expect(r.ok).toBe(false);
    expect(r.hosts).toEqual([
      { host: "registry.npmjs.org", ok: false, reason: "not-public" },
      { host: "api.github.com", ok: true },
      { host: "x.example.com", ok: false, reason: "not-allowed" },
    ]);
  });

  it("Zeitgrenze: hängende exec ergibt timeout ohne Abbruch, Sandbox wird zerstört", async () => {
    const { sandbox, calls } = fakeSandbox({ hang: true });
    const r = await run(sandbox, ["registry.npmjs.org"], 50);
    expect(r.ok).toBe(false);
    expect(r.hosts).toEqual([{ host: "registry.npmjs.org", ok: false, reason: "timeout" }]);
    expect(calls.destroyed).toEqual(["sb-1"]);
  });

  it("Fehler beim Anlegen der Sandbox: error im Ergebnis, kein Wurf", async () => {
    const { sandbox, calls } = fakeSandbox({ createFails: true });
    const r = await run(sandbox, ["registry.npmjs.org"]);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/docker nicht erreichbar/);
    expect(calls.destroyed).toEqual([]);
  });

  it("Prüfskript scheitert: error", async () => {
    const { sandbox, calls } = fakeSandbox({ code: 127 });
    const r = await run(sandbox, ["registry.npmjs.org"]);
    expect(r.ok).toBe(false);
    expect(r.error).toBeDefined();
    expect(calls.destroyed).toEqual(["sb-1"]);
  });

  it("übergibt networkAllow, aber keine gitEnv oder Zugangsdaten; kein Probe-Repo bleibt liegen", async () => {
    const dir = tempDir();
    const { sandbox, calls } = fakeSandbox();
    await runNetSelfTest({ sandbox, networkAllow: ["registry.npmjs.org"], probeDir: dir, log });
    const input = calls.create[0] as { networkAllow: string[]; gitEnv?: unknown; image?: unknown };
    expect(input.networkAllow).toEqual(["registry.npmjs.org"]);
    expect("gitEnv" in input).toBe(false);
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
  });

  it("leere Hostliste: keine Sandbox", async () => {
    const { sandbox, calls } = fakeSandbox();
    const r = await run(sandbox, []);
    expect(calls.create).toEqual([]);
    expect(r.ok).toBe(false);
    expect(r.error).toBe("keine Hosts freigegeben");
    expect(r.npmAllowed).toBe(false);
  });

  it("Wildcards werden nicht geprüft (not-checked) und sind nicht der Fehler", async () => {
    const { sandbox, calls } = fakeSandbox();
    const r = await run(sandbox, ["*.npmjs.org", "api.github.com"]);
    expect(r.ok).toBe(true);
    expect(r.npmAllowed).toBe(true);
    expect(JSON.parse(calls.exec[0]?.[3] ?? "[]")).toEqual(["api.github.com"]);
    expect(r.hosts).toContainEqual({ host: "*.npmjs.org", ok: true, reason: "not-checked" });
  });
});

describe("hostCovered / classify", () => {
  it("Wildcard gilt nur für Subdomains", () => {
    expect(hostCovered(["*.npmjs.org"], "registry.npmjs.org")).toBe(true);
    expect(hostCovered(["*.npmjs.org"], "npmjs.org")).toBe(false);
    expect(hostCovered(["api.github.com"], "registry.npmjs.org")).toBe(false);
  });

  it("Gründe passen zu den echten Texten des Egress-Proxys", () => {
    const source = readFileSync(join(import.meta.dirname, "../../../plugins/sandbox-docker/image/egress-proxy.mjs"), "utf8");
    for (const text of ["Host nicht freigegeben", "Zieladresse nicht öffentlich", "Name nicht auflösbar", "Port nicht freigegeben"]) expect(source).toContain(text);
    expect(source).toContain("Quine-Egress: ${text}");
    expect(classify(403, "Quine-Egress: Host nicht freigegeben")).toBe("not-allowed");
    expect(classify(403, "Quine-Egress: Zieladresse nicht öffentlich")).toBe("not-public");
    expect(classify(502, "Quine-Egress: Name nicht auflösbar")).toBe("dns");
    expect(classify(403, "Quine-Egress: Port nicht freigegeben")).toBe("port");
    expect(classify(502, "Quine-Egress: Ziel nicht erreichbar")).toBe("error");
    expect(classify(0, "timeout")).toBe("timeout");
    expect(classify(200, "")).toBe("ok");
  });

  it("das Prüfskript ist gültiges JavaScript", () => {
    expect(() => new Function("require", "process", PROBE_SCRIPT)).not.toThrow();
  });
});
