import { describe, expect, it, vi } from "vitest";
import { pushResult, setup } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

type ErrorReply = { error: { code: string; message: string } };
type Claim = { job: { id: string; lockToken: string }; branch?: string } | undefined;

describe("scm.branchTemplate", () => {
  it("im Register: Projekt-Ebene, Standard {{ task.id }}", async () => {
    const h = await setup();
    const r = await h.api<{ registry: { key: string }[] }>("GET", "/api/settings");
    expect(r.json.registry.find((e) => e.key === "scm.branchTemplate")).toMatchObject({ scope: "project", default: "{{ task.id }}", format: "liquid-template", section: "scm" });
  });

  it("ungültige Vorlage ⇒ 400 mit Meldung", async () => {
    const h = await setup();
    const p = await h.project();
    const path = `/api/projects/${p.id}/settings`;
    for (const bad of ["{{ nope }}", "{{ title | nofilter }}", "{{ title "]) {
      const r = await h.api<ErrorReply>("PATCH", path, { "scm.branchTemplate": bad });
      expect(r.status, bad).toBe(400);
      expect(r.json.error.message).toContain("scm.branchTemplate");
    }
    expect((await h.api("PATCH", path, { "scm.branchTemplate": "{{ ticket.id }}-{{ title | words: 10 }}" })).status).toBe(200);
  });

  it("Vorschau mit Beispiel-Ticket und Fehlertext", async () => {
    const h = await setup();
    const p = await h.project();
    const ok = await h.api<{ ok: boolean; branch: string }>("POST", `/api/projects/${p.id}/branch-preview`, { template: "{{ ticket.id }}-{{ title | words: 2 }}" });
    expect(ok.json).toEqual({ ok: true, branch: "quine/248-branch-namen-per" });
    const bad = await h.api<{ ok: boolean; error: string }>("POST", `/api/projects/${p.id}/branch-preview`, { template: "{{ nope }}" });
    expect(bad.json.ok).toBe(false);
    expect(bad.json.error).toMatch(/undefined variable/);
  });

  it("Standard: claim und push.branch bleiben quine/<task-id>", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id, { title: "Login bauen" });
    await h.queued(t.id);
    const claim = (await h.claim({ kinds: ["build"] })) as Claim;
    expect(claim?.branch).toBe(`quine/${t.id}`);
  });

  it("Name wird beim ersten Build festgelegt, Titeländerung benennt nicht um; push.branch wird dagegen geprüft", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "scm.branchTemplate": "{{ title | words: 3 }}" })).status).toBe(200);
    const t = await h.task(p.id, { title: "Größe ändern bitte jetzt" });
    await h.queued(t.id);
    const claim = (await h.claim({ kinds: ["build"] })) as Claim;
    expect(claim?.branch).toBe("quine/groesse-aendern-bitte");
    // anderer Titel/Vorlage ändert nichts mehr
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "scm.branchTemplate": "x-{{ task.id }}" });
    const wrong = await h.worker<ErrorReply>(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: pushResult(t.id, { push: { branch: `quine/${t.id}`, commit: "a".repeat(40) } }) });
    expect(wrong.status).toBe(400);
    expect(wrong.json.error.message).toContain("quine/groesse-aendern-bitte");
    const good = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: pushResult(t.id, { push: { branch: "quine/groesse-aendern-bitte", commit: "a".repeat(40) } }) });
    expect(good.status).toBe(200);
  });

  it("Kollision ⇒ kurze Task-ID als Suffix", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "scm.branchTemplate": "{{ title }}" });
    const a = await h.task(p.id, { title: "Gleicher Titel" });
    const b = await h.task(p.id, { title: "Gleicher Titel" });
    await h.queued(a.id);
    await h.queued(b.id);
    const first = (await h.claim({ kinds: ["build"] })) as Claim;
    const second = (await h.claim({ kinds: ["build"] })) as Claim;
    expect(first?.branch).toBe("quine/gleicher-titel");
    expect(second?.branch).toMatch(/^quine\/gleicher-titel-[a-z0-9]+$/);
    expect(second?.branch).not.toBe(first?.branch);
  });
});
