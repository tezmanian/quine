import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  egressNetworkArgs,
  execArgs,
  internalNetworkArgs,
  logArgs,
  proxyConnectArgs,
  proxyReadyArgs,
  proxyRunArgs,
  sandboxRunArgs,
  type SandboxRunOptions,
} from "../src/docker-args.js";
import { resourceNames } from "../src/names.js";
import { ID1 } from "./helpers.js";

const names = resourceNames(ID1);
const base: SandboxRunOptions = {
  id: ID1,
  names,
  image: "quine-sandbox:latest",
  worktree: "/data/sandboxes/x",
  mounts: [],
  user: "1000:1000",
  memory: "4g",
  cpus: "2",
  pidsLimit: 512,
  readOnlyRootfs: true,
  withProxy: true,
};

/** Wert hinter einer Option (erstes Vorkommen). */
function value(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
function values(args: string[], flag: string): string[] {
  return args.flatMap((a, i) => (a === flag ? [args[i + 1] as string] : []));
}

describe("sandboxRunArgs", () => {
  const args = sandboxRunArgs({ ...base, mounts: [{ host: "/home/u/.claude", container: "/home/agent/.claude", readOnly: true }] });

  it("läuft im internen Netz, ohne Rechte, mit Grenzen", () => {
    expect(args.slice(0, 3)).toEqual(["run", "-d", "--name"]);
    expect(value(args, "--name")).toBe(names.container);
    expect(value(args, "--network")).toBe(names.internalNet);
    expect(value(args, "--cap-drop")).toBe("ALL");
    expect(value(args, "--security-opt")).toBe("no-new-privileges");
    expect(args).toContain("--init");
    expect(value(args, "--user")).toBe("1000:1000");
    expect(value(args, "--memory")).toBe("4g");
    expect(value(args, "--memory-swap")).toBe("4g");
    expect(value(args, "--cpus")).toBe("2");
    expect(value(args, "--pids-limit")).toBe("512");
    expect(args).toContain("--read-only");
  });

  it("nichts, was die Isolierung aufweicht", () => {
    const joined = args.join(" ");
    for (const flag of ["--privileged", "--pid", "--ipc", "--uts", "--publish", "-p", "-P", "--publish-all", "--cap-add", "--device", "--volumes-from", "--add-host", "--userns", "--net", "--security-opt=seccomp=unconfined"]) {
      expect([flag, args.includes(flag) || args.some((a) => a.startsWith(`${flag}=`))]).toEqual([flag, false]);
    }
    expect(value(args, "--network")).not.toBe("host");
    expect(value(args, "--network")).not.toBe("bridge");
    for (const bad of ["docker.sock", "seccomp=unconfined", "apparmor=unconfined"]) expect([bad, joined.includes(bad)]).toEqual([bad, false]);
    expect(args).not.toContain("-v");
    expect(args).not.toContain("--volume");
  });

  it("hängt den Klon als /workspace und die Mounts ein; CLI-Anmeldeordner nur lesend", () => {
    expect(values(args, "--mount")).toEqual([
      "type=bind,source=/data/sandboxes/x,target=/workspace",
      "type=bind,source=/home/u/.claude,target=/home/agent/.claude,readonly",
    ]);
    expect(value(args, "-w")).toBe("/workspace");
  });

  it("Proxy-Umgebung zeigt auf den Proxy-Container im internen Netz", () => {
    const envs = values(args, "-e");
    const proxy = `http://${names.proxy}:3128`;
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) expect(envs).toContain(`${name}=${proxy}`);
    expect(envs).toContain("NO_PROXY=localhost,127.0.0.1,::1");
  });

  it("ohne Proxy keine Proxy-Variablen: Die Sandbox hat dann gar kein Netz", () => {
    const envs = values(sandboxRunArgs({ ...base, withProxy: false }), "-e");
    expect(envs.some((e) => /proxy/i.test(e))).toBe(false);
  });

  it("schreibbar sind nur /workspace, /tmp und das Home-Verzeichnis (tmpfs, begrenzt)", () => {
    expect(values(args, "--tmpfs")).toEqual(["/tmp:rw,nosuid,exec,size=1g,mode=1777", "/home/agent:rw,nosuid,exec,size=1g,mode=0700,uid=1000,gid=1000"]);
    expect(values(sandboxRunArgs({ ...base, user: "1234:5678" }), "--tmpfs")[1]).toContain("uid=1234,gid=5678");
    expect(sandboxRunArgs({ ...base, readOnlyRootfs: false })).not.toContain("--read-only");
  });

  it("Git darf den Ordner benutzen, auch wenn er einem anderen Benutzer gehört", () => {
    const envs = values(args, "-e");
    expect(envs).toEqual(expect.arrayContaining(["GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=safe.directory", "GIT_CONFIG_VALUE_0=/workspace", "HOME=/home/agent"]));
  });

  it("Labels für Aufräumen; Befehl hält den Container am Leben", () => {
    expect(values(args, "--label")).toEqual(["quine.managed=true", `quine.sandbox=${ID1}`, "quine.role=sandbox"]);
    expect(args.slice(-3)).toEqual(["quine-sandbox:latest", "sleep", "infinity"]);
  });

  it("Pfade mit Leerzeichen bleiben ein Argument (keine Shell im Spiel)", () => {
    const a = sandboxRunArgs({ ...base, worktree: "C:\\Users\\Max Muster\\data\\x" });
    expect(values(a, "--mount")[0]).toBe("type=bind,source=C:\\Users\\Max Muster\\data\\x,target=/workspace");
  });
});

describe("Netze und Proxy", () => {
  it("internes Netz ohne Zugang nach außen, Egress-Netz normal; beide mit Labels", () => {
    expect(internalNetworkArgs(ID1, names)).toEqual(["network", "create", "--internal", "--label", "quine.managed=true", "--label", `quine.sandbox=${ID1}`, "--label", "quine.role=network", names.internalNet]);
    const egress = egressNetworkArgs(ID1, names);
    expect(egress).not.toContain("--internal");
    expect(egress.at(-1)).toBe(names.egressNet);
  });

  it("der Proxy startet nur im internen Netz und bekommt danach das Egress-Netz", () => {
    const args = proxyRunArgs({ id: ID1, names, image: "quine-sandbox:latest", allow: ["api.github.com", "*.npmjs.org"], ports: [80, 443] });
    expect(value(args, "--network")).toBe(names.internalNet);
    expect(args).toContain("--read-only");
    expect(value(args, "--cap-drop")).toBe("ALL");
    expect(value(args, "--user")).toBe("1000:1000");
    expect(args).not.toContain("--publish");
    expect(values(args, "-e")).toEqual(["QUINE_ALLOW=api.github.com,*.npmjs.org", "QUINE_PORTS=80,443", "QUINE_PROXY_PORT=3128"]);
    expect(args.slice(-3)).toEqual(["quine-sandbox:latest", "node", "/opt/quine/egress-proxy.mjs"]);
    expect(proxyConnectArgs(names)).toEqual(["network", "connect", names.egressNet, names.proxy]);
  });

  it("Bereitschaftsprüfung läuft im Proxy-Container", () => {
    const args = proxyReadyArgs(names);
    expect(args.slice(0, 3)).toEqual(["exec", names.proxy, "node"]);
    expect(args.at(-1)).toContain("3128");
  });
});

describe("Logrotation", () => {
  it("Sandbox und Proxy rotieren ihre Logs und setzen die Optionen vor dem Image", () => {
    const sandbox = sandboxRunArgs(base);
    const proxy = proxyRunArgs({ id: ID1, names, image: "quine-sandbox:latest", allow: [], ports: [443] });
    for (const args of [sandbox, proxy]) {
      expect(value(args, "--log-driver")).toBe("json-file");
      expect(values(args, "--log-opt")).toEqual(["max-size=10m", "max-file=3"]);
      expect(args.indexOf("--log-opt")).toBeLessThan(args.indexOf("quine-sandbox:latest"));
    }
    expect(logArgs).toContain("max-file=3");
  });
});

describe("execArgs", () => {
  it("Befehl ohne Shell im Klon; Zeitlimit im Container, aufgerundet auf ganze Sekunden", () => {
    expect(execArgs("c", ["git", "status"], 1500)).toEqual(["exec", "-w", "/workspace", "c", "timeout", "-k", "5", "2", "git", "status"]);
    expect(execArgs("c", ["x"], 1)[7]).toBe("1");
    expect(execArgs("c", ["x"], 600_000)[7]).toBe("600");
  });

  it("Argumente werden nie zusammengesetzt oder verändert", () => {
    const cmd = ["sh", "-c", "echo $HOME; echo fertig"];
    expect(execArgs("c", cmd, 1000).slice(8)).toEqual(cmd);
  });
});

describe("deploy/docker-compose.yml", () => {
  it("jeder Dienst setzt die Logrotation über den Anker x-logging", () => {
    const text = readFileSync(resolve(__dirname, "../../../deploy/docker-compose.yml"), "utf8");
    expect(text).toMatch(/x-logging: &logging\n  driver: json-file\n  options:\n    max-size: "10m"\n    max-file: "3"/);
    const services = text.split(/^services:\n/m)[1]?.split(/^volumes:/m)[0] ?? "";
    const blocks = services.split(/^  (?=[a-z][\w-]*:\n)/m).filter((b) => /^[a-z]/.test(b));
    expect(blocks.length).toBe(4);
    for (const b of blocks) expect(b, b.split("\n")[0]).toContain("logging: *logging");
  });
});
