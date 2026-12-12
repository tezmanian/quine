import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { reconcileItems } from "../src/project-skills.js";
import { validateSkillList } from "../src/settings.js";
import { TOKEN, asSession, authFakeState, loginAs, setup, type Harness } from "./helpers.js";
import { skillMd, zipOf } from "./skill-fixtures.js";

vi.setConfig({ testTimeout: 60_000 });

type Err = { error: { code: string; message: string } };
type Added = { name: string; stand: string; created: boolean; scripts: boolean };

async function upload(h: Harness, zip: Buffer, headers: Record<string, string> = {}): Promise<{ status: number; json: Added & Err }> {
  const res = await createApp(h.quine).request("/api/skills", { method: "POST", body: new Uint8Array(zip), headers: { "content-type": "application/zip", ...headers } });
  return { status: res.status, json: (await res.json()) as Added & Err };
}

describe("/api/skills", () => {
  it("Upload, Liste, Detail, Dateien, Löschen", async () => {
    const h = await setup();
    const up = await upload(h, zipOf({ "SKILL.md": skillMd("demo"), "notes/a.md": "x" }));
    expect(up).toMatchObject({ status: 201, json: { name: "demo", created: true, scripts: false } });
    expect((await upload(h, zipOf({ "SKILL.md": skillMd("demo"), "notes/a.md": "x" }))).status).toBe(200);
    const list = await h.api<{ skills: { name: string; stand: string; source: string }[] }>("GET", "/api/skills");
    expect(list.json.skills).toMatchObject([{ name: "demo", stand: up.json.stand, source: "upload" }]);
    const detail = await h.api<{ usedBy: string[]; stands: unknown[] }>("GET", "/api/skills/demo");
    expect(detail.json).toMatchObject({ usedBy: [], stands: [{ stand: up.json.stand }] });
    const files = await h.api<{ files: { path: string }[]; skillMd: string }>("GET", `/api/skills/demo/${up.json.stand}/files`);
    expect(files.json.files.map((f) => f.path)).toEqual(["SKILL.md", "notes/a.md"]);
    expect(files.json.skillMd).toContain("name: demo");
    expect((await h.api("GET", "/api/skills/ghost")).status).toBe(404);
    expect((await h.api("GET", "/api/skills/demo/0123456789abcdef/files")).status).toBe(404);
    expect((await h.api("DELETE", "/api/skills/demo")).status).toBe(204);
    expect((await h.api("GET", "/api/skills/demo")).status).toBe(404);
  });
  it("ein Wurzelordner um den Skill wird abgelöst", async () => {
    const h = await setup();
    expect((await upload(h, zipOf({ "demo/SKILL.md": skillMd("demo"), "demo/b.md": "x" }))).json).toMatchObject({ name: "demo", created: true });
  });
  it("lehnt ungültige Uploads ab (422), große (413), Müll", async () => {
    const h = await setup();
    expect((await upload(h, zipOf({ "x.md": "x" }))).status).toBe(422);
    expect((await upload(h, zipOf({ "SKILL.md": skillMd("demo"), "../evil.md": "x" }))).status).toBe(422);
    expect((await upload(h, zipOf({ "SKILL.md": skillMd("demo"), ".env": "A=1" }))).status).toBe(422);
    expect((await upload(h, zipOf({ "SKILL.md": skillMd("demo") }, [{ path: "l", symlink: true, data: Buffer.from("SKILL.md") }]))).status).toBe(422);
    expect((await upload(h, Buffer.from("kein zip, aber genug Text hier drin"))).status).toBe(422);
    expect((await upload(h, Buffer.alloc(1024), { "content-length": String(9 * 1024 * 1024) })).status).toBe(413);
    const bomb = await upload(h, zipOf({ "SKILL.md": skillMd("demo") }, [{ path: "big", data: Buffer.alloc(6 * 1024 * 1024), deflate: true }]));
    expect(bomb.status).toBe(422);
    expect((await h.api<{ skills: unknown[] }>("GET", "/api/skills")).json.skills).toEqual([]);
  });
  it("Git: ungültige URLs 400; Update nur bei Git-Quelle", async () => {
    const h = await setup();
    expect((await h.api<Err>("POST", "/api/skills/git", { url: "http://example.com/a.git" })).json.error.code).toBe("invalid_git_url");
    expect((await h.api("POST", "/api/skills/git", { url: "https://example.com/a.git", ref: "--upload-pack=x" })).status).toBe(400);
    expect((await h.api("POST", "/api/skills/git", { nope: 1 })).status).toBe(400);
    await upload(h, zipOf({ "SKILL.md": skillMd("demo") }));
    expect((await h.api<Err>("POST", "/api/skills/demo/update/preview")).json.error.code).toBe("not_git");
    expect((await h.api("POST", "/api/skills/demo/update/apply", { token: "x", commit: "zz" })).status).toBe(400);
  });
  it("Löschen: 409 solange ein Agent den Skill nennt", async () => {
    const h = await setup();
    await upload(h, zipOf({ "SKILL.md": skillMd("demo") }));
    await h.api("PUT", "/api/agent-defaults", { defaults: { implementer: { skills: "quine:demo" } } });
    const r = await h.api<Err>("DELETE", "/api/skills/demo");
    expect(r.status).toBe(409);
    expect(r.json.error.message).toContain("global/implementer");
    expect((await h.api<{ usedBy: string[] }>("GET", "/api/skills/demo")).json.usedBy).toContain("global/implementer");
    await h.api("PUT", "/api/agent-defaults", { defaults: { implementer: { skills: "all" } } });
    expect((await h.api("DELETE", "/api/skills/demo")).status).toBe(204);
  });
  it("nur Admin: 401 ohne Anmeldung, 403 für Mitglieder", async () => {
    const h = await setup({ auth: { allowedUsers: ["ada", "bob"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    Object.assign(authFakeState().accounts, { ada: { subject: "1", login: "ada" }, bob: { subject: "2", login: "bob" } });
    const admin = (await loginAs(h, "ada")).json;
    const member = (await loginAs(h, "bob")).json;
    await h.quine.storage.auth?.users.update(member.user.id, { role: "member" });
    expect((await h.request("GET", "/api/skills")).status).toBe(401);
    for (const [m, p] of [["GET", "/api/skills"], ["POST", "/api/skills/git"], ["DELETE", "/api/skills/x"], ["POST", "/api/skills/x/update/preview"]] as const) {
      expect((await asSession(h, member.sessionToken)(m, p, m === "POST" ? {} : undefined)).status, `${m} ${p}`).toBe(403);
    }
    expect((await asSession(h, admin.sessionToken)("GET", "/api/skills")).status).toBe(200);
  });
});

describe("Agenten: quine:/repo:, Vorrang und Abgleich", () => {
  it("validateSkillList nimmt Präfixe, aber nur strikt", () => {
    expect(validateSkillList("quine:a, repo:b, c")).toBeNull();
    for (const bad of ["quine:", "repo:../x", "foo:bar", "quine:quine:a", "all, quine:a"]) expect(validateSkillList(bad), bad).not.toBeNull();
  });
  it("reconcileItems: Repo vor Sammlung mit conflict, Präfixe erzwingen", () => {
    const col = { a: "1111111111111111", b: "2222222222222222" };
    expect(reconcileItems("a, quine:b, repo:c, d", ["a", "c"], col)).toEqual([
      { name: "a", source: "repo", available: true, conflict: true },
      { name: "b", source: "quine", stand: col.b, available: true },
      { name: "c", source: "repo", available: true },
      { name: "d", source: "quine", available: false },
    ]);
    expect(reconcileItems("quine:a", ["a"], col)[0]).toMatchObject({ source: "quine", available: true });
    expect(reconcileItems("repo:b", [], col)[0]).toMatchObject({ source: "repo", available: false });
    expect(reconcileItems("all", ["x"], col)).toEqual([{ name: "x", source: "repo", available: true }]);
  });
  it("GET /agents zeigt die Sammlung live; der Claim trägt Name, Stand, Hash; Lauf merkt sich den Stand (Version 3)", async () => {
    const h = await setup();
    const p = await h.project();
    const up = await upload(h, zipOf({ "SKILL.md": skillMd("demo"), "run.sh": "echo" }));
    await h.api("PUT", "/api/agent-defaults", { defaults: { planner: { skills: "quine:demo, quine:fehlt" } } });
    const view = await h.api<{ agents: { role: string; skillsCheck: { items: { name: string; source: string; available: boolean; stand?: string }[] } }[]; skillSources: { collection: string[] } }>("GET", `/api/projects/${p.id}/agents`);
    expect(view.json.skillSources.collection).toEqual(["demo"]);
    expect(view.json.agents.find((a) => a.role === "planner")?.skillsCheck.items).toEqual([
      { name: "demo", source: "quine", stand: up.json.stand, available: true },
      { name: "fehlt", source: "quine", available: false },
    ]);
    const t = await h.task(p.id);
    const claim = await h.claim({ kinds: ["plan"] });
    expect(claim?.task.id).toBe(t.id);
    expect(claim?.agentOptions.collection).toMatchObject([{ name: "demo", stand: up.json.stand, forced: true }]);
    expect(claim?.agentOptions.collection?.[0]?.hash).toMatch(/^[0-9a-f]{64}$/);
    const run = await h.api<{ skills?: { name: string; stand: string }[] }>("GET", `/api/runs/${claim?.run.id}`);
    expect(run.json.skills).toEqual([{ name: "demo", stand: up.json.stand }]);
    // laufender Lauf hält den Stand: Stand löschen geht nicht, Skill löschen geht erst ohne Profil und Lauf
    await h.api("PUT", "/api/agent-defaults", { defaults: { planner: { skills: "all" } } });
    expect((await h.api("DELETE", "/api/skills/demo")).status).toBe(409);
  });
});

describe("Worker-API der Sammlung", () => {
  it("resolve und Download mit Hash-Manifest; falscher Stand 404; ohne Token 401", async () => {
    const h = await setup();
    const up = await upload(h, zipOf({ "SKILL.md": skillMd("demo"), "run.sh": "echo" }));
    const res = await h.worker<{ skills: { name: string; found: boolean; hash?: string }[] }>("/skills/resolve", { skills: [{ name: "demo", stand: up.json.stand }, { name: "demo", stand: "0123456789abcdef" }] });
    expect(res.json.skills.map((s) => s.found)).toEqual([true, false]);
    const get = await h.request<{ hash: string; stand: string; files: { path: string; sha256: string; data: string; exec: boolean }[] }>("GET", `/worker/skills/demo/${up.json.stand}`, undefined, { authorization: `Bearer ${TOKEN}` });
    expect(get.status).toBe(200);
    expect(get.json.hash).toBe(res.json.skills[0]?.hash);
    const run = get.json.files.find((f) => f.path === "run.sh");
    expect(run).toMatchObject({ exec: false });
    expect(createHash("sha256").update(Buffer.from(run?.data ?? "", "base64")).digest("hex")).toBe(run?.sha256);
    expect((await h.request("GET", "/worker/skills/demo/0123456789abcdef", undefined, { authorization: `Bearer ${TOKEN}` })).status).toBe(404);
    expect((await h.request("GET", `/worker/skills/demo/${up.json.stand}`)).status).toBe(401);
    expect((await h.worker("/skills/resolve", { skills: [{ name: "../x", stand: "zz" }] })).status).toBe(400);
    expect((await h.worker("/skills/resolve", { skills: [] }, null)).status).toBe(401);
  });
});
