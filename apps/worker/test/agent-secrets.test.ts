import { describe, expect, it } from "vitest";
import { AgentCredentials, returnRefreshed } from "../src/agent-secrets.js";
import type { AgentSecretGrant } from "../src/api.js";
import { HttpError, NetworkError } from "../src/api.js";
import { findSecret } from "../src/secrets.js";

// Beispielwerte nur zur Laufzeit zusammengesetzt (keine Token-Muster im Quelltext)
const part = (...p: string[]): string => p.join("");
const authOf = (tag: string): { text: string; access: string; refresh: string; id: string } => {
  const access = part("acc", "-", tag, "-0123456789abcdef");
  const refresh = part("ref", "-", tag, "-0123456789abcdef");
  const id = part("idt", "-", tag, "-0123456789abcdef");
  return { text: JSON.stringify({ tokens: { access_token: access, refresh_token: refresh, id_token: id }, last_refresh: "x" }), access, refresh, id };
};
const OLD = authOf("alt");
const NEW = authOf("neu");
const NAME = "CODEX_AUTH_JSON";
const grant = (over: Partial<AgentSecretGrant> = {}): AgentSecretGrant => ({ name: NAME, value: OLD.text, version: 7, scope: "global", rotating: true, ...over });

describe("AgentCredentials", () => {
  it("übernimmt nur Namen, die das Agent-Plugin deklariert", () => {
    const c = new AgentCredentials([NAME]);
    const r = c.adopt([grant(), grant({ name: "ANDERES_SECRET", value: "anderer-wert-12345678" })]);
    expect(r.adopted).toEqual([{ name: NAME, scope: "global" }]);
    expect(r.ignored).toEqual(["ANDERES_SECRET"]);
    expect(Object.keys(c.view()!.values)).toEqual([NAME]);
    expect(c.known().map((k) => k.name)).toEqual([NAME]);
  });

  it("ohne Angabe deklarierter Namen wird nichts übernommen (fail closed)", () => {
    const c = new AgentCredentials(undefined);
    expect(c.adopt([grant()]).adopted).toEqual([]);
    expect(c.view()).toBeUndefined();
    expect(c.known()).toEqual([]);
  });

  it("leitet aus JSON die Einzelwerte ab (access_token, refresh_token, id_token) und kennt Alt- und Neuwert", () => {
    const c = new AgentCredentials([NAME]);
    c.adopt([grant()]);
    for (const v of [OLD.text, OLD.access, OLD.refresh, OLD.id]) expect(findSecret(`x ${v} y`, c.known())).toBe(NAME);
    expect(findSecret(NEW.refresh, c.known())).toBeUndefined();
    c.update(NAME, NEW.text);
    for (const v of [OLD.refresh, OLD.access, NEW.text, NEW.access, NEW.refresh, NEW.id]) expect(findSecret(v, c.known())).toBe(NAME);
    // auch kodiert
    expect(findSecret(Buffer.from(NEW.refresh).toString("hex"), c.known())).toBe(NAME);
    expect(findSecret(encodeURIComponent(OLD.refresh), c.known())).toBe(NAME);
  });

  it("die Sicht zeigt den aktuellen Wert, aber weder JSON noch Aufzählung noch Text", () => {
    const c = new AgentCredentials([NAME]);
    c.adopt([grant()]);
    const view = c.view()!;
    expect(view.values[NAME]).toBe(OLD.text);
    const task = { prompt: "x", credentials: view };
    for (const text of [JSON.stringify(task), String(JSON.stringify(view)), JSON.stringify({ ...view }), String(c), JSON.stringify(c)]) {
      expect(text).not.toContain(OLD.refresh);
      expect(text).not.toContain(OLD.access);
    }
    expect(Object.keys(view)).toEqual(["refreshed"]);
    view.refreshed(NAME, NEW.text);
    expect(c.view()!.values[NAME]).toBe(NEW.text); // Folgelauf bekommt den erneuerten Wert
  });

  it("update: unbekannte Namen und leere Werte werden ignoriert", () => {
    const c = new AgentCredentials([NAME]);
    c.adopt([grant()]);
    c.update("UNBEKANNT", NEW.text);
    c.update(NAME, "");
    expect(c.view()!.values[NAME]).toBe(OLD.text);
    expect(c.changed()).toEqual([]);
  });

  it("changed: nur rotierende Werte, nur bei Abweichung vom Ausgangswert, mit Version", () => {
    const c = new AgentCredentials([NAME, "CLAUDE_CODE_OAUTH_TOKEN"]);
    c.adopt([grant(), grant({ name: "CLAUDE_CODE_OAUTH_TOKEN", value: part("claude", "-wert-", "1234567890"), rotating: false, version: 2 })]);
    expect(c.changed()).toEqual([]);
    c.update(NAME, NEW.text);
    c.update("CLAUDE_CODE_OAUTH_TOKEN", part("claude", "-neu-", "1234567890"));
    expect(c.changed()).toEqual([{ name: NAME, value: NEW.text, version: 7 }]);
    c.update(NAME, OLD.text); // zurück auf den Ausgangswert: nichts zu melden
    expect(c.changed()).toEqual([]);
  });

  it("dispose verwirft alles", () => {
    const c = new AgentCredentials([NAME]);
    c.adopt([grant()]);
    c.update(NAME, NEW.text);
    c.dispose();
    expect(c.view()).toBeUndefined();
    expect(c.known()).toEqual([]);
    expect(c.changed()).toEqual([]);
    expect(c.adopt([grant()]).adopted).toEqual([]);
  });
});

describe("returnRefreshed", () => {
  const fresh = (): AgentCredentials => {
    const c = new AgentCredentials([NAME]);
    c.adopt([grant()]);
    return c;
  };
  const noWait = { delaysMs: [0, 0, 0], sleep: async () => undefined };

  it("sendet nur bei Änderung, einmal, mit Version", async () => {
    const calls: unknown[] = [];
    const send = async (b: unknown) => (calls.push(b), { applied: true });
    const c = fresh();
    expect(await returnRefreshed(c, send, noWait)).toEqual([]);
    expect(calls).toEqual([]);
    c.update(NAME, NEW.text);
    expect(await returnRefreshed(c, send, noWait)).toEqual([{ name: NAME, status: "applied" }]);
    expect(calls).toEqual([{ name: NAME, value: NEW.text, version: 7 }]);
  });

  it("wiederholt bei Netzfehler und 5xx, nicht bei 4xx", async () => {
    const c = fresh();
    c.update(NAME, NEW.text);
    let n = 0;
    const waits: number[] = [];
    const flaky = async () => {
      if (++n === 1) throw new NetworkError("weg");
      if (n === 2) throw new HttpError(503, "x", "x");
      return { applied: true };
    };
    expect(await returnRefreshed(c, flaky, { delaysMs: [1, 2, 3], sleep: async (ms) => void waits.push(ms) })).toEqual([{ name: NAME, status: "applied" }]);
    expect(n).toBe(3);
    expect(waits).toEqual([1, 2]);

    let m = 0;
    const out = await returnRefreshed(c, async () => (m++, Promise.reject(new HttpError(409, "lock_lost", `Wert ${NEW.refresh}`))), noWait);
    expect(m).toBe(1);
    expect(out).toEqual([{ name: NAME, status: "failed", reason: "HTTP 409 (lock_lost)" }]);
    expect(JSON.stringify(out)).not.toContain(NEW.refresh);
  });

  it("gibt nach allen Versuchen auf (ohne Wert im Ergebnis); stale und unchanged sind eigene Ergebnisse", async () => {
    const c = fresh();
    c.update(NAME, NEW.text);
    let n = 0;
    const out = await returnRefreshed(c, async () => (n++, Promise.reject(new NetworkError(`Server nicht erreichbar ${NEW.text}`))), noWait);
    expect(n).toBe(4);
    expect(out).toEqual([{ name: NAME, status: "failed", reason: "Server nicht erreichbar" }]);
    expect(await returnRefreshed(c, async () => ({ applied: false, reason: "stale" }), noWait)).toEqual([{ name: NAME, status: "stale" }]);
    expect(await returnRefreshed(c, async () => ({ applied: false, reason: "unchanged" }), noWait)).toEqual([{ name: NAME, status: "unchanged" }]);
  });
});
