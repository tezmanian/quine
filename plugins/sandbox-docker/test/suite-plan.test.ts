import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sandboxRunArgs } from "../src/docker-args.js";
import { resourceNames } from "../src/names.js";
import { DEFAULT_CONFIG } from "../src/provider.js";
import { SUITE_STEPS, buildSuitePlan } from "../src/suite-plan.js";
import { ID1, setupProvider } from "./helpers.js";

const value = (args: string[], flag: string): string | undefined => args[args.indexOf(flag) + 1];

describe("buildSuitePlan", () => {
  const worktree = "/data/sandbox-suite/x";
  const plan = buildSuitePlan({ id: ID1, worktree });
  const n = resourceNames(ID1);

  it("startet Netze, Proxy und Sandbox in der Reihenfolge des Providers", () => {
    expect(plan.setup.map((s) => s.args.slice(0, 2).join(" "))).toEqual([
      "network create",
      "network create",
      "run -d",
      "network connect",
      "exec quine-sbx-" + ID1 + "-proxy",
      "run -d",
    ]);
  });

  it("benutzt dieselben Aufrufe wie DockerSandboxProvider.create (keine zweite Kopie der Optionen)", async () => {
    const { provider, calls, repo } = await setupProvider({ ids: [ID1] });
    await provider.create({ repoUrl: repo, branch: "main", networkAllow: ["registry.npmjs.org"] });
    // Ohne Klon und Prüfungen: nur die Aufrufe, die Netze, Proxy und Container anlegen.
    const provided = calls.filter((c) => ["network", "run", "exec"].includes(c[0] as string));
    // Der Provider legt den Klon unter workDir ab; für den Vergleich zählt nur der Mount.
    const mount = (args: string[]): string[] => args.map((a) => (a.startsWith("type=bind,source=") ? "MOUNT" : a));
    expect(plan.setup.map((s) => mount(s.args))).toEqual(provided.map(mount));
  });

  it("Sandbox: ohne Rechte, read-only, tmpfs, Grenzen, Proxy", () => {
    const run = plan.setup[plan.setup.length - 1]?.args as string[];
    expect(run).toEqual(
      sandboxRunArgs({
        id: ID1,
        names: n,
        image: "quine-sandbox:latest",
        worktree,
        mounts: [],
        user: value(run, "--user") as string,
        memory: DEFAULT_CONFIG.memory,
        cpus: DEFAULT_CONFIG.cpus,
        pidsLimit: DEFAULT_CONFIG.pidsLimit,
        readOnlyRootfs: true,
        withProxy: true,
      }),
    );
    expect(value(run, "--cap-drop")).toBe("ALL");
    expect(value(run, "--security-opt")).toBe("no-new-privileges");
    expect(run).toContain("--read-only");
    expect(run.filter((a) => a === "--tmpfs")).toHaveLength(2);
    expect(run).toContain(`HTTPS_PROXY=http://${n.proxy}:3128`);
  });

  it("Proxy erlaubt nur die Registry", () => {
    const proxy = plan.setup[2]?.args as string[];
    expect(proxy).toContain("QUINE_ALLOW=registry.npmjs.org");
  });

  it("ohne Allowlist: kein Proxy, kein Netz nach außen", () => {
    const p = buildSuitePlan({ id: ID1, worktree, allow: [] });
    expect(p.setup.map((s) => s.args[0])).toEqual(["network", "run"]);
    expect(p.setup[1]?.args.join(" ")).not.toContain("HTTPS_PROXY");
  });

  it("begrenzt cpus auf die des Docker-Hosts", () => {
    const p = buildSuitePlan({ id: ID1, worktree, cpus: "8", hostCpus: 2 });
    expect(value(p.setup[p.setup.length - 1]?.args as string[], "--cpus")).toBe("2");
  });

  it("führt install, typecheck, build und test einzeln mit Zeitlimit im Container aus", () => {
    expect(plan.steps.map((s) => s.name)).toEqual(["install", "typecheck", "build", "test"]);
    expect(SUITE_STEPS.map((s) => s.cmd.join(" "))).toEqual(["pnpm install --frozen-lockfile", "pnpm typecheck", "pnpm -r build", "pnpm -r --no-bail --if-present test"]);
    for (const s of plan.steps) expect(s.args.slice(0, 5)).toEqual(["exec", "-w", "/workspace", n.container, "timeout"]);
  });

  it("räumt auf: Ordner im Container leeren, dann Container, Proxy, Netze", () => {
    expect(plan.cleanupFolder).toContain("--network");
    expect(plan.teardown.map((t) => t.args.join(" "))).toEqual([
      `rm -f ${n.container}`,
      `rm -f ${n.proxy}`,
      `network rm ${n.egressNet}`,
      `network rm ${n.internalNet}`,
    ]);
  });
});

describe("scripts/sandbox-suite.sh", () => {
  const script = fileURLToPath(new URL("../../../scripts/sandbox-suite.sh", import.meta.url));
  const diagnose = fileURLToPath(new URL("../../../scripts/sandbox-diagnose.sh", import.meta.url));
  it("hat gültige Bash-Syntax", () => {
    expect(existsSync(script)).toBe(true);
    execFileSync("bash", ["-n", script]);
  });
  it("ShellCheck, falls vorhanden (Befund als Text)", (ctx) => {
    try {
      execFileSync("shellcheck", ["--version"], { stdio: "ignore" });
    } catch {
      ctx.skip(); // sichtbar als übersprungen: shellcheck fehlt in dieser Umgebung (auf ubuntu-latest in der CI vorinstalliert)
    }
    let ausgabe = "";
    try {
      execFileSync("shellcheck", ["-f", "gcc", script, diagnose], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string };
      ausgabe = `${err.stdout ?? ""}${err.stderr ?? ""}` || String(e);
    }
    expect(ausgabe).toBe("");
  });
  it("legt den Git-Stand mit git clone --local --no-hardlinks an, nicht per cp -a .git", () => {
    const text = readFileSync(script, "utf8");
    expect(text).toContain("git clone --quiet --local --no-hardlinks");
    expect(text).not.toMatch(/cp -a .*\.git/);
  });
  it("enthält keine eigene Kopie der Docker-Optionen", () => {
    const text = readFileSync(script, "utf8");
    for (const opt of ["--cap-drop", "--security-opt", "--read-only", "--tmpfs", "--pids-limit", "--memory", "--cpus", "--user"]) {
      expect(text, opt).not.toContain(opt);
    }
  });
});
