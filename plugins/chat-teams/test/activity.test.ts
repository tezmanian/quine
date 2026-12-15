import { describe, expect, it } from "vitest";
import { channelOf, makeRef, parseRef, stripHtml, translateActivity } from "../src/activity.js";
import { TENANT, USER, activity } from "./helpers.js";

const opts = { tenantId: TENANT };

describe("translateActivity", () => {
  it("verwirft fremde Kanäle", () => {
    for (const channelId of ["webchat", "directline", undefined]) expect(translateActivity(activity({ channelId }), { tenantId: TENANT })).toBeUndefined();
  });

  it("Erwähnung im Kanal → @quine, ohne HTML, Absender aus aadObjectId", () => {
    const r = translateActivity(activity(), opts);
    expect(r?.event).toMatchObject({
      service: "teams",
      id: "1700000000001",
      channel: "19_abc@thread.tacv2",
      direct: false,
      sender: { id: USER, name: "Bob", bot: false },
      text: "@quine Baue X",
      ref: "19:abc@thread.tacv2;messageid=1700000000000|1700000000001",
      at: "2026-12-15T10:00:00.000Z",
    });
    expect(r?.conversation).toBe("19:abc@thread.tacv2;messageid=1700000000000");
  });

  it("Direktnachricht: direct, Text ohne Erwähnung bleibt, HTML und Entitäten entfernt, Antwort-Bezug", () => {
    const r = translateActivity(
      activity({ text: "<p>a &amp; b<br>c</p>", entities: [], conversation: { id: "a:1xyz", conversationType: "personal", tenantId: TENANT }, replyToId: "55" }),
      opts,
    );
    expect(r?.event).toMatchObject({ direct: true, text: "a & bc", replyTo: "a:1xyz|55", channel: "a_1xyz" });
  });

  it("Button (Action.Submit als message mit value) und invoke", () => {
    const base = { text: undefined, replyToId: "77", entities: [] };
    const a = translateActivity(activity({ ...base, value: { quineButton: "approve" } }), opts);
    expect(a?.event).toMatchObject({ button: "approve", text: "", ref: expect.stringMatching(/\|77$/) });
    const b = translateActivity(activity({ type: "invoke", name: "adaptiveCard/action", value: { action: { data: { quineButton: "reject" } } } }), opts);
    expect(b?.event.button).toBe("reject");
    expect(translateActivity(activity({ value: { quineButton: "merge" }, text: undefined }), opts)).toBeUndefined();
  });

  it("verwirft fremden Mandanten, leere Mandanten-Einstellung, Bots, fehlende AAD-ID, andere Arten und leeren Text", () => {
    expect(translateActivity(activity({ conversation: { id: "19:abc@thread.tacv2", tenantId: "ffffffff-0000-0000-0000-000000000000" } }), opts)).toBeUndefined();
    expect(translateActivity(activity({ conversation: { id: "19:abc@thread.tacv2" } }), opts)).toBeUndefined();
    expect(translateActivity(activity(), { tenantId: "" })).toBeUndefined();
    expect(translateActivity(activity({ from: { id: "29:b", aadObjectId: USER, role: "bot" } }), opts)).toBeUndefined();
    expect(translateActivity(activity({ from: { id: "28:bot", aadObjectId: USER } }), opts)).toBeUndefined();
    expect(translateActivity(activity({ from: { id: "29:b", name: "x" } }), opts)).toBeUndefined();
    expect(translateActivity(activity({ from: { id: "29:b", aadObjectId: "nicht-eine-id" } }), opts)).toBeUndefined();
    expect(translateActivity(activity({ type: "conversationUpdate" }), opts)).toBeUndefined();
    expect(translateActivity(activity({ text: "<at>Quine</at>" }), opts)).toBeUndefined();
  });

  it("verwirft zu lange oder ungültige Kennungen", () => {
    expect(translateActivity(activity({ conversation: { id: `19:${"a".repeat(250)}`, tenantId: TENANT } }), opts)).toBeUndefined();
    expect(translateActivity(activity({ conversation: { id: "19:a|b", tenantId: TENANT } }), opts)).toBeUndefined();
    expect(translateActivity(activity({ id: "x|y" }), opts)).toBeUndefined();
    expect(translateActivity(activity({ id: "a".repeat(101) }), opts)).toBeUndefined();
  });
});

describe("Verweise und Hilfen", () => {
  it("parseRef prüft Form, Länge und Zeichen", () => {
    expect(parseRef(makeRef("19:abc@thread.tacv2", "123"))).toEqual({ conversation: "19:abc@thread.tacv2", activity: "123" });
    for (const bad of ["", "a", "a|b|c", "|1", "a|", "a b|1", `${"x".repeat(201)}|1`, `a|${"1".repeat(101)}`, "a|../x"]) expect(parseRef(bad)).toBeUndefined();
  });

  it("channelOf passt zu chat.channels (<dienst>:<kennung>)", () => {
    const channel = channelOf("19:abc@thread.tacv2;messageid=1");
    expect(`teams:${channel}`).toMatch(/^[a-z][a-z0-9-]{0,30}:[-A-Za-z0-9_.@]{1,100}$/);
  });

  it("stripHtml", () => {
    expect(stripHtml("<b>x</b>&nbsp;&lt;y&gt;")).toBe("x <y>");
  });
});
