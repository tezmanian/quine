import { describe, expect, it } from "vitest";
import { AgentSecrets, checkRefreshedValue, checkTransport, hostnameOf, normalizeValue, type TransportCheck } from "../src/agent-secrets.js";
import { silentLogger } from "../src/log.js";
import { SecretsVault } from "../src/secrets-vault.js";
import { tempDir } from "./helpers.js";

const KEY = "ab".repeat(32);
const OK: TransportCheck = { ok: true };
const PLAIN: TransportCheck = { ok: false, reason: "plain_http" };

/** Beispielwerte nur zur Laufzeit zusammensetzen */
const token = (tag: string) => ["tok", tag, "x".repeat(24)].join("-");
const authJson = (access: string, refresh: string, extra: Record<string, unknown> = {}) => JSON.stringify({ tokens: { access_token: access, refresh_token: refresh }, ...extra });

function make(options: { live?: Set<string>; enabled?: boolean } = {}) {
  const vault = new SecretsVault({ dataDir: tempDir(), key: KEY, log: silentLogger });
  const known: string[] = ["server-geheimnis-1234"];
  const live = options.live ?? new Set<string>();
  const svc = new AgentSecrets({
    vault,
    log: silentLogger,
    enabled: () => options.enabled ?? true,
    allowPlainHttpHosts: () => ["server"],
    declared: (plugin) => [
      { plugin: "fake", names: ["FAKE_AGENT_TOKEN", "CODEX_AUTH_JSON"] },
      { plugin: "other", names: ["OTHER_AGENT_TOKEN"] },
    ].filter((d) => plugin === undefined || d.plugin === plugin),
    known,
    jobLive: async (id) => live.has(id),
  });
  vault.reserveNames(() => svc.declaredNames().map((d) => d.name));
  return { vault, svc, known, live };
}
const issue = (svc: AgentSecrets, jobId: string, over: Partial<Parameters<AgentSecrets["issue"]>[0]> = {}) =>
  svc.issue({ jobId, projectId: "p1", plugin: "fake", capable: true, transport: OK, ...over });

describe("Auflösung: Rangfolge und Rückfall", () => {
  it("Projekt vor global vor nichts; nur deklarierte Namen des Plugins", async () => {
    const { vault, svc } = make();
    await vault.set("agents", "FAKE_AGENT_TOKEN", token("global"), "a");
    await vault.set("agents", "OTHER_AGENT_TOKEN", token("fremd"), "a");
    let out = await issue(svc, "j1");
    expect(out.grants.map((g) => [g.name, g.value, g.scope, g.version, g.rotating])).toEqual([["FAKE_AGENT_TOKEN", token("global"), "global", 1, false]]);
    await vault.set("p1", "FAKE_AGENT_TOKEN", token("projekt"), "a");
    out = await issue(svc, "j2");
    expect(out.grants[0]).toMatchObject({ value: token("projekt"), scope: "project" });
    // anderes Projekt: global
    out = await issue(svc, "j3", { projectId: "p2" });
    expect(out.grants[0]).toMatchObject({ value: token("global"), scope: "global" });
    // Löschen der Überschreibung: Rückfall auf global; Löschen von global: nichts (.env des Workers)
    await vault.delete("p1", "FAKE_AGENT_TOKEN");
    expect((await issue(svc, "j4")).grants[0]).toMatchObject({ scope: "global" });
    await vault.delete("agents", "FAKE_AGENT_TOKEN");
    expect(await issue(svc, "j5")).toEqual({ grants: [], skipped: [] });
  });

  it("Plugin ohne Angabe: nur die Namen des Standard-Plugins (claude-code ist hier nicht deklariert)", async () => {
    const { vault, svc } = make();
    await vault.set("agents", "FAKE_AGENT_TOKEN", token("global"), "a");
    expect((await issue(svc, "j1", { plugin: undefined })).grants).toEqual([]);
  });

  it("ausgeschaltet, ohne Fähigkeit oder ohne Schlüssel: nichts", async () => {
    const off = make({ enabled: false });
    await off.vault.set("agents", "FAKE_AGENT_TOKEN", token("a"), "a");
    expect(await issue(off.svc, "j1")).toEqual({ grants: [], skipped: [] });
    const on = make();
    await on.vault.set("agents", "FAKE_AGENT_TOKEN", token("a"), "a");
    expect(await issue(on.svc, "j1", { capable: false })).toEqual({ grants: [], skipped: [] });
    const noKey = new AgentSecrets({ vault: new SecretsVault({ dataDir: tempDir(), key: undefined, log: silentLogger }), log: silentLogger, enabled: () => true, allowPlainHttpHosts: () => [], declared: () => [{ plugin: "fake", names: ["FAKE_AGENT_TOKEN"] }], known: [], jobLive: async () => true });
    expect(await issue(noKey, "j1")).toEqual({ grants: [], skipped: [] });
  });

  it("unsicherer Transport: nichts ausgegeben, Hinweis nennt nur Namen und Grund", async () => {
    const { vault, svc } = make();
    await vault.set("agents", "FAKE_AGENT_TOKEN", token("global"), "a");
    const out = await issue(svc, "j1", { transport: PLAIN });
    expect(out.grants).toEqual([]);
    expect(out.skipped).toEqual([{ name: "FAKE_AGENT_TOKEN", reason: "transport" }]);
    expect(JSON.stringify(out)).not.toContain(token("global"));
  });

  it("Werte stehen für die Dauer des Jobs in den bekannten Secrets, JSON-Einzelwerte inklusive, danach nicht mehr", async () => {
    const { vault, svc, known } = make();
    const access = token("access");
    const refresh = token("refresh");
    await vault.set("agents", "CODEX_AUTH_JSON", authJson(access, refresh), "a");
    await issue(svc, "j1");
    expect(known).toContain(access);
    expect(known).toContain(refresh);
    svc.release("j1");
    expect(known).toEqual(["server-geheimnis-1234"]);
  });
});

describe("Sperre je Zugang für rotierende Werte", () => {
  it("höchstens ein Job gleichzeitig; Freigabe bei complete/fail (release) und bei Ablauf der Sperre", async () => {
    const { vault, svc, live } = make();
    await vault.set("agents", "CODEX_AUTH_JSON", authJson(token("a"), token("r")), "a");
    live.add("j1");
    const first = await issue(svc, "j1");
    expect(first.grants.map((g) => [g.name, g.rotating])).toEqual([["CODEX_AUTH_JSON", true]]);
    live.add("j2");
    const second = await issue(svc, "j2");
    expect(second.grants).toEqual([]);
    expect(second.skipped).toEqual([{ name: "CODEX_AUTH_JSON", reason: "busy" }]);
    // Freigabe durch complete/fail
    svc.release("j1");
    expect((await issue(svc, "j3")).grants).toHaveLength(1);
    // Absturz des Workers: Sperre von j3 abgelaufen (nicht mehr live)
    live.add("j4");
    expect((await issue(svc, "j4")).grants).toHaveLength(1);
    expect(svc.grantedNames("j3")).toEqual([]);
  });

  it("anderer Zugang (Projekt-Überschreibung) sperrt nicht; nicht rotierende Werte sperren nie", async () => {
    const { vault, svc, live } = make();
    await vault.set("agents", "CODEX_AUTH_JSON", authJson(token("a"), token("r")), "a");
    await vault.set("p2", "CODEX_AUTH_JSON", authJson(token("b"), token("s")), "a");
    await vault.set("agents", "FAKE_AGENT_TOKEN", token("t"), "a");
    live.add("j1").add("j2").add("j3");
    expect((await issue(svc, "j1")).grants).toHaveLength(2);
    expect((await issue(svc, "j2", { projectId: "p2" })).grants.map((g) => `${g.name}:${g.scope}`)).toEqual(["FAKE_AGENT_TOKEN:global", "CODEX_AUTH_JSON:project"]);
    const third = await issue(svc, "j3", { projectId: "p3" });
    expect(third.grants.map((g) => g.name)).toEqual(["FAKE_AGENT_TOKEN"]);
    expect(third.skipped).toEqual([{ name: "CODEX_AUTH_JSON", reason: "busy" }]);
  });
});

describe("Rückgabe", () => {
  async function granted() {
    const ctx = make();
    const access = token("access");
    const refresh = token("refresh");
    await ctx.vault.set("agents", "CODEX_AUTH_JSON", authJson(access, refresh), "a");
    ctx.live.add("j1");
    await issue(ctx.svc, "j1");
    return { ...ctx, access, refresh };
  }

  it("übernimmt einen gültigen neuen Wert mit der Version aus dem Claim; Alt- und Neuwert bleiben bis Laufende bekannt", async () => {
    const { svc, vault, known, refresh } = await granted();
    const neu = authJson(token("access2"), token("refresh2"), { last_refresh: "x" });
    const out = await svc.accept({ jobId: "j1", name: "CODEX_AUTH_JSON", value: neu, version: 1, actor: "job:j1" });
    expect(out).toMatchObject({ status: "applied", version: 2, scope: "global" });
    expect((await vault.resolveWithVersion("agents", "CODEX_AUTH_JSON"))?.value).toBe(neu);
    expect(known).toContain(refresh);
    expect(known).toContain(token("refresh2"));
    svc.release("j1");
    expect(known).toEqual(["server-geheimnis-1234"]);
  });

  it("einmal je Lauf; nur ausgegebene rotierende Namen; Version muss zum Claim passen", async () => {
    const { svc } = await granted();
    const neu = authJson(token("a2"), token("r2"));
    await expect(svc.accept({ jobId: "j1", name: "FAKE_AGENT_TOKEN", value: neu, version: 1, actor: "x" })).rejects.toMatchObject({ status: 409, code: "agent_secret_not_issued" });
    await expect(svc.accept({ jobId: "anderer", name: "CODEX_AUTH_JSON", value: neu, version: 1, actor: "x" })).rejects.toMatchObject({ status: 409 });
    await expect(svc.accept({ jobId: "j1", name: "CODEX_AUTH_JSON", value: neu, version: 7, actor: "x" })).rejects.toMatchObject({ status: 400, code: "agent_secret_version" });
    expect((await svc.accept({ jobId: "j1", name: "CODEX_AUTH_JSON", value: neu, version: 1, actor: "x" })).status).toBe("applied");
    await expect(svc.accept({ jobId: "j1", name: "CODEX_AUTH_JSON", value: neu, version: 1, actor: "x" })).rejects.toMatchObject({ status: 409, code: "agent_secret_already_returned" });
  });

  it("veraltete Version (ein anderer Stand wurde geschrieben) wird verworfen, der neuere bleibt", async () => {
    const { svc, vault } = await granted();
    const newer = authJson(token("neuer"), token("neuerr"));
    await vault.set("agents", "CODEX_AUTH_JSON", newer, "admin");
    const out = await svc.accept({ jobId: "j1", name: "CODEX_AUTH_JSON", value: authJson(token("a2"), token("r2")), version: 1, actor: "x" });
    expect(out.status).toBe("stale");
    expect((await vault.resolveWithVersion("agents", "CODEX_AUTH_JSON"))?.value).toBe(newer);
  });

  it("per API gesetzt oder gelöscht nach dem Claim: veraltet, auch wenn die Version zufällig gleich wäre", async () => {
    const { svc, vault } = await granted();
    await vault.delete("agents", "CODEX_AUTH_JSON");
    await vault.set("agents", "CODEX_AUTH_JSON", authJson(token("neu"), token("neur")), "admin"); // wieder Version 1
    svc.invalidate("agents", "CODEX_AUTH_JSON");
    const out = await svc.accept({ jobId: "j1", name: "CODEX_AUTH_JSON", value: authJson(token("a2"), token("r2")), version: 1, actor: "x" });
    expect(out.status).toBe("stale");
  });

  it("unveränderter Wert wird nicht geschrieben", async () => {
    const { svc, vault, access, refresh } = await granted();
    const out = await svc.accept({ jobId: "j1", name: "CODEX_AUTH_JSON", value: authJson(access, refresh), version: 1, actor: "x" });
    expect(out.status).toBe("unchanged");
    expect((await vault.resolveWithVersion("agents", "CODEX_AUTH_JSON"))?.version).toBe(1);
  });

  it("ungültige Werte werden abgelehnt, der alte Wert bleibt", async () => {
    const { known, access, refresh } = await granted();
    const original = authJson(access, refresh);
    const secret = "server-geheimnis-1234";
    const cases: [string, string][] = [
      ["kein JSON", "das ist kein json"],
      ["falsche Form", JSON.stringify({ tokens: { access_token: token("x") } })],
      ["Array", "[1,2]"],
      ["zu groß", authJson(token("a"), "r".repeat(40_000))],
      ["enthält ein bekanntes Secret", authJson(token("a"), `${token("r")}${secret}`)],
    ];
    for (const [label, value] of cases) {
      const fresh = make();
      await fresh.vault.set("agents", "CODEX_AUTH_JSON", original, "a");
      fresh.live.add("j9");
      await issue(fresh.svc, "j9");
      fresh.known.push(...known.filter((k) => !fresh.known.includes(k)));
      const out = await fresh.svc.accept({ jobId: "j9", name: "CODEX_AUTH_JSON", value, version: 1, actor: "x" });
      expect(out.status, label).toBe("rejected");
      expect(JSON.stringify(out)).not.toContain(secret);
      expect((await fresh.vault.resolveWithVersion("agents", "CODEX_AUTH_JSON"))?.value, label).toBe(original);
    }
  });

  it("checkRefreshedValue: Codes ohne Wert, einzeilige Form; normalizeValue macht JSON einzeilig", () => {
    const value = authJson(token("a"), token("r"));
    expect(checkRefreshedValue(JSON.stringify(JSON.parse(value), null, 2), [])).toEqual({ ok: true, value });
    expect(checkRefreshedValue("{", [])).toEqual({ ok: false, code: "not_json" });
    expect(checkRefreshedValue(value, [token("a")])).toEqual({ ok: false, code: "known_secret" });
    expect(normalizeValue(`  ${JSON.stringify({ a: 1 }, null, 2)}\n`)).toBe('{"a":1}');
    expect(normalizeValue("  plain-token  ")).toBe("plain-token");
  });
});

describe("Transport", () => {
  const base = { host: "quine.example.org", trustProxy: false } as const;
  it("https ist zulässig; Loopback und Namen der Liste auch ohne https; sonst nicht", () => {
    expect(checkTransport({ ...base, protocol: "https:" }, [])).toEqual({ ok: true });
    for (const host of ["localhost:3001", "127.0.0.1:3001", "[::1]:3001", "127.0.0.5", "server:3001", "SERVER"]) expect(checkTransport({ ...base, protocol: "http:", host }, ["server"]).ok, host).toBe(true);
    for (const host of ["quine.example.org", "10.0.0.5:3001", "evil.example/server", undefined]) expect(checkTransport({ ...base, protocol: "http:", host }, ["server"]).ok, String(host)).toBe(false);
    expect(checkTransport({ ...base, protocol: "http:", host: "server" }, [])).toEqual({ ok: false, reason: "plain_http" });
  });

  it("Proxy-Header sperren Loopback und Liste auch ohne trustProxy; ohne Header und bei https bleibt es ok", () => {
    const plain = { protocol: "http:", trustProxy: false } as const;
    for (const host of ["localhost:3000", "server"]) {
      expect(checkTransport({ ...plain, host, forwarded: true }, ["server"]), host).toEqual({ ok: false, reason: "proxy_plain_http" });
      expect(checkTransport({ ...plain, host, forwarded: true, forwardedProto: "https" }, ["server"]).ok, host).toBe(false);
      expect(checkTransport({ ...plain, host }, ["server"]).ok, host).toBe(true);
    }
    expect(checkTransport({ protocol: "https:", host: "localhost", trustProxy: false, forwarded: true }, [])).toEqual({ ok: true });
  });

  it("hinter trustProxy zählt X-Forwarded-Proto; ein Proxy ohne https öffnet auch die Liste nicht; ohne trustProxy ist der Header ohne Wirkung", () => {
    const proxied = { protocol: "http:", host: "server", trustProxy: true } as const;
    expect(checkTransport({ ...proxied, forwardedProto: "https", forwarded: true }, [])).toEqual({ ok: true });
    expect(checkTransport({ ...proxied, forwardedProto: "http", forwarded: true }, ["server"])).toEqual({ ok: false, reason: "proxy_plain_http" });
    expect(checkTransport({ ...proxied, forwarded: true }, ["server"])).toEqual({ ok: false, reason: "proxy_plain_http" });
    expect(checkTransport({ protocol: "http:", host: "quine.example.org", trustProxy: false, forwardedProto: "https", forwarded: true }, ["server"]).ok).toBe(false);
    expect(hostnameOf("[::1]:3001")).toBe("::1");
    expect(hostnameOf("Server:3001")).toBe("server");
  });
});
