import { describe, expect, it } from "vitest";
import { TeamsClient, TeamsError, buildActivity, isAllowedServiceUrl, scrub } from "../src/client.js";
import { APP_ID, SERVICE_URL, accessToken, fakeFetch, json, password } from "./helpers.js";

const secrets = async (name: string): Promise<string | undefined> => (name === "TEAMS_APP_ID" ? APP_ID : name === "TEAMS_APP_PASSWORD" ? password() : undefined);

function make(send: Response | Error = json({ id: "9001" }), tokenRes: Response | Error = json({ access_token: accessToken(), expires_in: 3600 })) {
  const f = fakeFetch((url) => (url.startsWith("https://login.microsoftonline.com/") ? tokenRes : send));
  let t = 0;
  const client = new TeamsClient({ secrets, fetch: f.fetch, now: () => t });
  return { f, client, advance: (ms: number) => (t += ms) };
}

describe("TeamsClient", () => {
  it("holt das Token (Client-Credentials) einmal und sendet eine Antwort", async () => {
    const { f, client } = make();
    const a = await client.send({ serviceUrl: SERVICE_URL, conversation: "19:abc@thread.tacv2", text: "Hallo", replyTo: "55" }, "quineButton");
    await client.send({ serviceUrl: SERVICE_URL, conversation: "19:abc@thread.tacv2", text: "Zwei" }, "quineButton");
    expect(a).toEqual({ id: "9001" });
    const tokenCalls = f.calls.filter((c) => c.url.includes("login.microsoftonline.com"));
    expect(tokenCalls).toHaveLength(1);
    const form = new URLSearchParams(String(tokenCalls[0]?.init?.body));
    expect(form.get("grant_type")).toBe("client_credentials");
    expect(form.get("client_id")).toBe(APP_ID);
    expect(form.get("client_secret")).toBe(password());
    const sends = f.calls.filter((c) => c.url.includes("smba"));
    expect(sends[0]?.url).toBe("https://smba.trafficmanager.net/emea/v3/conversations/19%3Aabc%40thread.tacv2/activities/55");
    expect(sends[1]?.url.endsWith("/activities")).toBe(true);
    expect((sends[0]?.init?.headers as Record<string, string>)["authorization"]).toBe(`Bearer ${accessToken()}`);
    expect(JSON.parse(String(sends[0]?.init?.body))).toEqual({ type: "message", text: "Hallo", textFormat: "plain" });
  });

  it("Token läuft ab → neu holen", async () => {
    const { f, client, advance } = make();
    const input = { serviceUrl: SERVICE_URL, conversation: "c", text: "x" };
    await client.send(input, "quineButton");
    advance(4_000_000);
    await client.send(input, "quineButton");
    expect(f.calls.filter((c) => c.url.includes("login.microsoftonline.com"))).toHaveLength(2);
  });

  it("Host-Prüfung: Token geht nie an fremde serviceUrl", async () => {
    for (const bad of ["https://evil.example/", "http://smba.trafficmanager.net/", "https://smba.trafficmanager.net.evil.example/", "https://user@smba.trafficmanager.net/", "https://smba.trafficmanager.net:8443/", "kein url"]) {
      const { f, client } = make();
      await expect(client.send({ serviceUrl: bad, conversation: "c", text: "x" }, "quineButton")).rejects.toThrow(/serviceUrl/);
      expect(f.calls).toHaveLength(0);
      expect(isAllowedServiceUrl(bad)).toBe(false);
    }
    expect(isAllowedServiceUrl(SERVICE_URL)).toBe(true);
  });

  it("Fehler ohne Zugangsdaten im Text", async () => {
    const leak = new Error(`connect failed for ${password()} und ${accessToken()}\nzweite Zeile`);
    const a = make(json({}, 500), leak);
    const e1 = await a.client.send({ serviceUrl: SERVICE_URL, conversation: "c", text: "x" }, "quineButton").catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(TeamsError);
    expect((e1 as Error).message).not.toContain(password());
    expect((e1 as Error).message).not.toContain("zweite");

    const b = make(new Error(`boom ${accessToken()}`));
    const e2 = (await b.client.send({ serviceUrl: SERVICE_URL, conversation: "c", text: "x" }, "quineButton").catch((e: unknown) => e)) as Error;
    expect(e2.message).not.toContain(accessToken());

    const c = make(json({ error: password() }, 403));
    const e3 = (await c.client.send({ serviceUrl: SERVICE_URL, conversation: "c", text: "x" }, "quineButton").catch((e: unknown) => e)) as TeamsError;
    expect(e3.message).toBe("Senden: HTTP 403");
    expect(e3.status).toBe(403);

    const d = make(undefined, json({ error: "invalid_client" }, 401));
    await expect(d.client.send({ serviceUrl: SERVICE_URL, conversation: "c", text: "x" }, "quineButton")).rejects.toThrow("Token-Abruf: HTTP 401");
  });

  it("fehlende Secrets: Fehler ohne Netzzugriff", async () => {
    const f = fakeFetch(() => json({}));
    const client = new TeamsClient({ secrets: async () => undefined, fetch: f.fetch });
    await expect(client.send({ serviceUrl: SERVICE_URL, conversation: "c", text: "x" }, "quineButton")).rejects.toThrow(/fehlt/);
    expect(f.calls).toHaveLength(0);
  });

  it("401 beim Senden verwirft das gemerkte Token", async () => {
    const { f, client } = make(json({}, 401));
    const input = { serviceUrl: SERVICE_URL, conversation: "c", text: "x" };
    await client.send(input, "quineButton").catch(() => undefined);
    await client.send(input, "quineButton").catch(() => undefined);
    expect(f.calls.filter((c) => c.url.includes("login.microsoftonline.com"))).toHaveLength(2);
  });
});

describe("buildActivity und scrub", () => {
  it("Adaptive Card mit Action.Submit und festem Schlüssel; Text gekürzt", () => {
    const card = buildActivity("x".repeat(5000), [{ id: "approve", label: "Freigeben" }, { id: "reject", label: "Ablehnen" }], "quineButton") as { attachments: { content: { body: { text: string }[]; actions: unknown[] } }[] };
    const content = card.attachments[0]?.content;
    expect(content?.body[0]?.text).toHaveLength(4000);
    expect(content?.actions).toEqual([
      { type: "Action.Submit", title: "Freigeben", data: { quineButton: "approve" } },
      { type: "Action.Submit", title: "Ablehnen", data: { quineButton: "reject" } },
    ]);
  });

  it("scrub ersetzt auch die URL-kodierte Form", () => {
    expect(scrub(`a ${password()} b ${encodeURIComponent(password())}`, [password()])).toBe("a *** b ***");
  });
});
