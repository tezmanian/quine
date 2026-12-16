import { describe, expect, it } from "vitest";
import { MatrixClient, MatrixError, SYNC_FILTER, TOKEN_SECRET, scrub } from "../src/client.js";
import { HOME, fakeApi, json, token } from "./helpers.js";

const make = (queue = {}, secret: string | undefined = token(), home = HOME) => {
  const api = fakeApi(queue);
  const client = new MatrixClient({ secrets: async (name) => (name === TOKEN_SECRET ? secret : undefined), homeserverUrl: home, fetch: api.fetch, txnId: () => "txn 1/é" });
  return { api, client };
};

describe("MatrixClient.sync", () => {
  it("erste Abfrage ohne Wartezeit und ohne since; danach since und Wartezeit in Millisekunden; Filter auf Textnachrichten", async () => {
    const { api, client } = make({ "GET sync": [json({ next_batch: "a" })] });
    await client.sync({ timeoutSeconds: 30 });
    await client.sync({ since: "a", timeoutSeconds: 30 });
    expect(api.calls[0]?.query.get("timeout")).toBe("0");
    expect(api.calls[0]?.query.has("since")).toBe(false);
    expect(api.calls[1]?.query.get("since")).toBe("a");
    expect(api.calls[1]?.query.get("timeout")).toBe("30000");
    expect(JSON.parse(api.calls[1]?.query.get("filter") ?? "")).toEqual(SYNC_FILTER);
    expect(SYNC_FILTER.room.timeline.types).toEqual(["m.room.message"]);
  });

  it("das Token steht nur im Header Authorization, nie in der URL", async () => {
    const { api, client } = make();
    await client.sync({ timeoutSeconds: 1 });
    expect(api.calls[0]?.headers["authorization"]).toBe(`Bearer ${token()}`);
    expect(api.calls[0]?.url).not.toContain(token());
    expect(api.calls[0]?.url.startsWith(`${HOME}/_matrix/client/v3/sync?`)).toBe(true);
  });

  it("liest das Token erst beim Aufruf und fordert nichts ohne Token oder ohne Homeserver", async () => {
    let reads = 0;
    const api = fakeApi();
    const client = new MatrixClient({ secrets: async () => (reads++, undefined), homeserverUrl: HOME, fetch: api.fetch });
    expect(reads).toBe(0);
    await expect(client.whoami()).rejects.toMatchObject({ name: "MatrixError", status: 401, fatal: true });
    const none = make({}, token(), "");
    expect(none.client.configured).toBe(false);
    await expect(none.client.whoami()).rejects.toThrow("homeserverUrl");
    expect(api.calls).toEqual([]);
    expect(none.api.calls).toEqual([]);
  });

  it("Basis-Adresse mit Pfad und abschließendem Schrägstrich", async () => {
    const { api, client } = make({}, token(), "https://example.org/matrix/");
    await client.whoami();
    expect(api.calls[0]?.url).toBe("https://example.org/matrix/_matrix/client/v3/account/whoami");
  });
});

describe("MatrixClient.sendMessage", () => {
  it("kodiert Raum-ID und Transaktionskennung im Pfad, sendet nur Klartext als Antwort (kein formatted_body)", async () => {
    const { api, client } = make({ "PUT send": [json({ event_id: "$neu" })] });
    const r = await client.sendMessage({ roomId: "!abc:example.org", text: "Hallo <b>x</b>", replyTo: "$ev:example.org" });
    expect(r).toEqual({ event_id: "$neu" });
    expect(api.calls[0]?.url).toBe(`${HOME}/_matrix/client/v3/rooms/${encodeURIComponent("!abc:example.org")}/send/m.room.message/${encodeURIComponent("txn 1/é")}`);
    expect(api.calls[0]?.body).toEqual({ msgtype: "m.text", body: "Hallo <b>x</b>", "m.relates_to": { "m.in_reply_to": { event_id: "$ev:example.org" } } });
    expect(api.calls[0]?.body).not.toHaveProperty("formatted_body");
    await client.sendMessage({ roomId: "!abc:example.org", text: "ohne" });
    expect(api.calls[1]?.body).toEqual({ msgtype: "m.text", body: "ohne" });
  });

  it("kürzt sehr lange Texte", async () => {
    const { api, client } = make();
    await client.sendMessage({ roomId: "!a:b", text: "x".repeat(70_000) });
    expect(String(api.calls[0]?.body["body"]).length).toBe(16_000);
  });
});

describe("Fehler", () => {
  it("429 M_LIMIT_EXCEEDED: retry_after_ms wird gelesen", async () => {
    const { client } = make({ "GET sync": [json({ errcode: "M_LIMIT_EXCEEDED", error: "Too many requests", retry_after_ms: 2500 }, 429)] });
    const error = await client.sync({ timeoutSeconds: 1 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MatrixError);
    expect(error).toMatchObject({ status: 429, errcode: "M_LIMIT_EXCEEDED", retryAfterMs: 2500, fatal: false });
    expect((error as Error).message).toContain("Ratenbegrenzung");
  });

  it("401 M_UNKNOWN_TOKEN ist fatal, 403 M_FORBIDDEN (kein Zutritt zu einem Raum) nicht", async () => {
    const { client } = make({ "GET sync": [json({ errcode: "M_UNKNOWN_TOKEN", error: "Unknown" }, 401)], "PUT send": [json({ errcode: "M_FORBIDDEN", error: "no" }, 403)] });
    await expect(client.sync({ timeoutSeconds: 1 })).rejects.toMatchObject({ fatal: true, status: 401 });
    await expect(client.sendMessage({ roomId: "!a:b", text: "x" })).rejects.toMatchObject({ fatal: false, status: 403 });
  });

  it("Meldungen enthalten nie das Token (Netzfehler und Fehlertext des Servers, auch URL-kodiert)", async () => {
    const t = token();
    const net = make({ "GET whoami": [new Error(`connect ECONNREFUSED Bearer ${t} ${encodeURIComponent(t)}`)] });
    const e1 = (await net.client.whoami().catch((e: unknown) => e)) as Error;
    expect(e1.message).toContain("nicht erreichbar");
    expect(e1.message).not.toContain(t);
    const srv = make({ "GET whoami": [json({ errcode: "M_UNKNOWN", error: `kaputt ${t}\nzweite Zeile` }, 500)] });
    const e2 = (await srv.client.whoami().catch((e: unknown) => e)) as Error;
    expect(e2.message).not.toContain(t);
    expect(e2.message).toContain("***");
    expect(e2.message).not.toContain("zweite Zeile");
    expect(scrub(`a ${t} b`, t)).toBe("a *** b");
    expect(scrub("x", undefined)).toBe("x");
  });

  it("keine gültige Antwort, whoami ohne Benutzer-ID", async () => {
    const bad = make({ "GET whoami": [new Response("<html>", { status: 502 })] });
    await expect(bad.client.whoami()).rejects.toMatchObject({ status: 502 });
    const noId = make({ "GET whoami": [json({})] });
    await expect(noId.client.whoami()).rejects.toThrow("Benutzer-ID");
  });
});

describe("MatrixClient.displayName", () => {
  it("kodiert die Matrix-ID im Pfad; Fehler ergeben undefined", async () => {
    const { api, client } = make({ "GET profile": [json({ displayname: "Quine Bot" })] });
    expect(await client.displayName("@quine:example.org")).toBe("Quine Bot");
    expect(api.calls[0]?.url).toBe(`${HOME}/_matrix/client/v3/profile/${encodeURIComponent("@quine:example.org")}`);
    const failing = make({ "GET profile": [json({ errcode: "M_NOT_FOUND" }, 404)] });
    expect(await failing.client.displayName("@x:y")).toBeUndefined();
  });
});
