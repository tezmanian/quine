import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NotificationStore, NotificationProblem, notificationTargetSchema, validateTarget, MAX_TARGETS_PER_PROJECT, type NotificationTarget } from "../src/notification-store.js";
import { SecretsVault } from "../src/secrets-vault.js";
import { silentLogger } from "../src/log.js";
import { tempDir } from "./helpers.js";

const KEY = "ab".repeat(32);
const SLACK = "https://hooks.slack.com/services/T000/B000/GEHEIMERWERT123";

async function make() {
  const dataDir = tempDir();
  const vault = new SecretsVault({ dataDir, key: KEY, log: silentLogger });
  const store = new NotificationStore({ dataDir, vault, quineHosts: ["quine.example.org"], log: silentLogger });
  return { dataDir, vault, store };
}
const hook = (over: Record<string, unknown> = {}) => ({ id: "slack", name: "Slack", kind: "webhook", url: "secret:slack-url", events: ["run-failed"], ...over });
const problemsOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (error) {
    expect(error).toBeInstanceOf(NotificationProblem);
    return `${(error as NotificationProblem).message} ${(error as NotificationProblem).problems.join(" | ")}`;
  }
  throw new Error("kein Fehler");
};

describe("Benachrichtigungsziele: Schema und Prüfung", () => {
  it("Standards, strikt, ID-Muster", () => {
    expect(notificationTargetSchema.parse({ id: "a", name: "A", kind: "email", to: ["a@example.org"] })).toMatchObject({ enabled: true, internal: false, events: [] });
    expect(notificationTargetSchema.safeParse({ id: "A", name: "A", kind: "email" }).success).toBe(false);
    expect(notificationTargetSchema.safeParse({ id: "a", name: "A", kind: "sms" }).success).toBe(false);
    expect(notificationTargetSchema.safeParse({ id: "a", name: "A", kind: "email", extra: 1 }).success).toBe(false);
    expect(notificationTargetSchema.safeParse({ id: "a", name: "A", kind: "email", events: ["nope"] }).success).toBe(false);
  });

  it("Webhook-Adresse nur als Verweis; Klartext und Token-Muster abgelehnt, ohne den Wert zu nennen", () => {
    const ctx = { secretNames: new Set(["slack-url"]), quineHosts: [], requireSecrets: true };
    const t = (o: Record<string, unknown>): NotificationTarget => notificationTargetSchema.parse(hook(o));
    expect(validateTarget(t({}), ctx)).toEqual([]);
    const plain = validateTarget(t({ url: SLACK }), ctx).join();
    expect(plain).toMatch(/secret:<name>/);
    expect(plain).not.toContain("GEHEIMERWERT");
    expect(validateTarget(t({ name: "ghp_abcdefghijklmnopqrstuvwx" }), ctx).join()).toMatch(/Zugangsdatum/);
    expect(validateTarget(t({ url: "secret:fehlt" }), ctx).join()).toMatch(/unbekanntes Geheimnis/);
    expect(validateTarget(t({ token: "Bearer abcdefgh12345" }), ctx).join()).toMatch(/secret:<name>/);
  });

  it("ntfy: Server https und öffentlich, Thema, Token als Verweis; email: Empfänger, keine Webfelder", () => {
    const ctx = { secretNames: new Set(["tok"]), quineHosts: ["quine.example.org"], requireSecrets: true };
    const ntfy = (o: Record<string, unknown>) => validateTarget(notificationTargetSchema.parse({ id: "n", name: "N", kind: "ntfy", topic: "quine-alarm", ...o }), ctx);
    expect(ntfy({})).toEqual([]);
    expect(ntfy({ url: "https://ntfy.example.org", token: "secret:tok" })).toEqual([]);
    expect(ntfy({ url: "http://ntfy.example.org" }).join()).toMatch(/https/);
    expect(ntfy({ url: "https://localhost:8080" }).join()).toMatch(/intern/);
    expect(ntfy({ url: "https://192.168.1.5" }).join()).toMatch(/intern/);
    expect(ntfy({ url: "https://quine.example.org" }).join()).toMatch(/Quine-Server/);
    expect(ntfy({ url: "https://u:p@ntfy.example.org" }).join()).toMatch(/Zugangsdaten/);
    expect(ntfy({ topic: "mit leerzeichen" }).join()).toMatch(/topic/);
    expect(ntfy({ token: "tok" }).join()).toMatch(/secret:<name>/);
    const mail = (o: Record<string, unknown>) => validateTarget(notificationTargetSchema.parse({ id: "m", name: "M", kind: "email", to: ["ops@example.org"], ...o }), ctx);
    expect(mail({})).toEqual([]);
    expect(mail({ to: [] }).join()).toMatch(/Empfänger/);
    expect(mail({ to: ["kaputt"] }).join()).toMatch(/E-Mail/);
    expect(mail({ url: "secret:tok" }).join()).toMatch(/nur bei/);
  });

  it("Ruhezeit: Zeitzone und Uhrzeit werden geprüft", () => {
    const ctx = { secretNames: new Set(["slack-url"]), quineHosts: [], requireSecrets: true };
    const q = (quiet: Record<string, unknown>) => validateTarget(notificationTargetSchema.parse(hook({ quiet })), ctx);
    expect(q({ from: "22:00", to: "07:00", tz: "Europe/Berlin" })).toEqual([]);
    expect(q({ from: "22:00", to: "07:00", tz: "Mars/Olympus" }).join()).toMatch(/Zeitzone/);
    expect(notificationTargetSchema.safeParse(hook({ quiet: { from: "25:00", to: "07:00", tz: "UTC" } })).success).toBe(false);
  });
});

describe("NotificationStore", () => {
  it("speichert atomar je Projekt, ohne Werte in der Datei, und liest zurück", async () => {
    const { dataDir, vault, store } = await make();
    await vault.set("p1", "slack-url", SLACK, "t");
    const saved = await store.put("p1", hook());
    expect(saved).toMatchObject({ id: "slack", url: "secret:slack-url" });
    const dir = join(dataDir, "projects", "p1");
    expect(readdirSync(dir).filter((f) => f.includes("notifications"))).toEqual(["notifications.json"]);
    const text = readFileSync(join(dir, "notifications.json"), "utf8");
    expect(text).toContain("secret:slack-url");
    expect(text).not.toContain("GEHEIMERWERT");
    expect(await store.list("p1")).toHaveLength(1);
    expect(await store.list("p2")).toEqual([]);
    await store.put("p1", hook({ name: "Neu" }));
    expect((await store.list("p1"))[0]?.name).toBe("Neu");
  });

  it("lehnt Klartext und fehlenden Tresorverweis ab; ausgeschaltete Ziele dürfen auf Fehlendes zeigen", async () => {
    const { store } = await make();
    expect(await problemsOf(store.put("p1", hook({ url: SLACK })))).toMatch(/secret:<name>/);
    expect(await problemsOf(store.put("p1", hook()))).toMatch(/unbekanntes Geheimnis slack-url/);
    await expect(store.put("p1", hook({ enabled: false }))).resolves.toMatchObject({ enabled: false });
    expect(await problemsOf(store.put("../x", hook({ enabled: false })))).toMatch(/Projektkennung/);
  });

  it("höchstens 10 Ziele je Projekt; Löschen und Ersetzen", async () => {
    const { store } = await make();
    for (let i = 0; i < MAX_TARGETS_PER_PROJECT; i++) await store.put("p1", { id: `m${i}`, name: "M", kind: "email", to: ["a@example.org"] });
    await expect(store.put("p1", { id: "mx", name: "M", kind: "email", to: ["a@example.org"] })).rejects.toMatchObject({ code: "limit" });
    await store.remove("p1", "m0");
    await expect(store.remove("p1", "m0")).rejects.toMatchObject({ code: "not_found" });
    await store.put("p1", { id: "mx", name: "M", kind: "email", to: ["a@example.org"] });
    await expect(store.replaceAll("p1", [{ id: "a", name: "A", kind: "email", to: ["a@example.org"] }, { id: "a", name: "A", kind: "email", to: ["a@example.org"] }])).rejects.toMatchObject({ code: "invalid" });
  });

  it("Vorlage übernehmen: Kopie; fehlt das Geheimnis im Projekt, kommt das Ziel ausgeschaltet", async () => {
    const { vault, store } = await make();
    await vault.set("global", "slack-url", SLACK, "t");
    await store.putTemplate(hook());
    expect((await store.templates()).map((t) => t.id)).toEqual(["slack"]);
    const first = await store.adoptTemplate("p1", "slack");
    expect(first.missingSecrets).toEqual(["slack-url"]);
    expect(first.target.enabled).toBe(false);
    await vault.set("p1", "slack-url", SLACK, "t");
    const second = await store.adoptTemplate("p1", "slack", "slack-2");
    expect(second).toMatchObject({ missingSecrets: [], target: { id: "slack-2", enabled: true } });
    await expect(store.adoptTemplate("p1", "gibt-es-nicht")).rejects.toMatchObject({ code: "not_found" });
    await store.removeTemplate("slack");
    expect(await store.templates()).toEqual([]);
  });

  it("zeigt, welche Geheimnisse verwendet werden", async () => {
    const { vault, store } = await make();
    await vault.set("p1", "slack-url", SLACK, "t");
    await store.put("p1", hook());
    expect(await store.usage("p1")).toEqual({ "slack-url": ["notification:slack"] });
  });

  it("eine beschädigte Datei gilt als leer", async () => {
    const { dataDir, store } = await make();
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(dataDir, "projects", "p1"), { recursive: true });
    writeFileSync(join(dataDir, "projects", "p1", "notifications.json"), "{kaputt");
    expect(await store.list("p1")).toEqual([]);
  });
});
