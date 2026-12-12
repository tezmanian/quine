import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Plan, Project, Task } from "@quine/plugin-sdk";
import { MAX_MENTIONS, Owners, type OwnersMode } from "../src/owners.js";
import { planComment } from "../src/ticket-comment.js";
import type { TicketIdentity } from "../src/ticket-identity.js";
import { setup } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const TRACKER = "@quine/plugin-tracker-github-issues";
const project = { id: "p1", name: "P", repoUrl: "https://github.com/o/r", scmPlugin: "scm", trackerPlugin: TRACKER, automation: "semi-auto", intakeLabel: "factory", maxParallelRuns: 1 } as Project;
const task = { id: "t1", projectId: "p1", title: "T" } as Task;

const CODEOWNERS = ["* @everyone @org/core", "/docs/ @docs-owner", "/.github/ @ci-owner", "/src/ @alice @BOB @nobody @dup @off", "/secret/ "].join("\n");

interface Account {
  userId: string;
  disabled?: boolean;
  approve?: boolean;
  review?: boolean;
}
/** Konten nach kleingeschriebenem Login; fehlt der Login: kein Konto */
function build(accounts: Record<string, Account>, over: { mode?: OwnersMode; plans?: Plan[]; applies?: boolean } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "owners-"));
  let mode: OwnersMode = over.mode ?? "route";
  const owners = new Owners({
    dataDir,
    mode: () => mode,
    identities: () => ({
      applies: () => over.applies ?? true,
      resolve: async (_t, login): Promise<TicketIdentity> => {
        const a = accounts[login.toLowerCase()];
        if (!a) return { kind: "none" };
        return { kind: "user", userId: a.userId, disabled: a.disabled ?? false, can: (r) => !a.disabled && ((r === "plan.approve" && a.approve === true) || (r === "task.manage" && a.review === true)) };
      },
    }),
    userName: async (id) => `Name ${id}`,
    getProject: async () => project,
    plansOf: async () => over.plans ?? [],
    log: { warn: () => {} },
  });
  return { owners, dataDir, setMode: (m: OwnersMode) => (mode = m) };
}
const plan = (files: string[]): Plan => ({ id: "pl1", taskId: "t1", summary: "S", steps: ["a"], files, tests: [], risks: [], author: { agent: "x" } }) as unknown as Plan;

const accounts = {
  alice: { userId: "u-alice", approve: true, review: true },
  bob: { userId: "u-bob", review: true }, // Schreibweise: @BOB in der Datei
  dup: { userId: "u-dup", disabled: true }, // gesperrt bzw. mehrdeutig
  "docs-owner": { userId: "u-docs", approve: true, review: true },
};

describe("Owners: Zuordnung", () => {
  it("ordnet Logins ohne Beachtung der Schreibweise Benutzern zu; Teams, fehlende und gesperrte Konten bleiben ohne Benutzer", async () => {
    const { owners } = build(accounts);
    await owners.record("p1", CODEOWNERS);
    const areas = await owners.areasFor(project, ["src/a.ts", "docs/x.md", "README.md", "secret/k"]);
    expect(areas.map((a) => a.area)).toEqual(["/src/", "/docs/", "*"]); // /secret/ ohne Besitzer: nicht aufgeführt
    const src = areas[0]!.owners;
    expect(src.find((o) => o.ref === "alice")).toMatchObject({ userId: "u-alice", username: "Name u-alice", canApprove: true, canReview: true });
    expect(src.find((o) => o.ref === "BOB")).toMatchObject({ userId: "u-bob", canApprove: false, canReview: true });
    expect(src.find((o) => o.ref === "nobody")).toMatchObject({ canApprove: false, canReview: false });
    expect(src.find((o) => o.ref === "nobody")?.userId).toBeUndefined();
    expect(src.find((o) => o.ref === "dup")?.userId).toBeUndefined(); // gesperrt/mehrdeutig: fail closed
    const root = areas[2]!.owners;
    expect(root.find((o) => o.kind === "team")).toMatchObject({ ref: "org/core", canApprove: false });
  });

  it("Dateien mit Repo-Präfix (weitere Repos) zählen nicht", async () => {
    const { owners } = build(accounts);
    await owners.record("p1", CODEOWNERS);
    expect(await owners.areasFor(project, ["web:src/a.ts"])).toEqual([]);
  });

  it("ohne Konten (kein auth-Plugin) ist nichts zuordenbar, die Bereiche bleiben", async () => {
    const { owners } = build(accounts, { applies: false });
    await owners.record("p1", CODEOWNERS);
    const areas = await owners.areasFor(project, ["docs/x.md"]);
    expect(areas[0]?.owners[0]).toMatchObject({ ref: "docs-owner", canApprove: false });
    expect(areas[0]?.owners[0]?.userId).toBeUndefined();
  });

  it("zu großer Text wird nicht gespeichert; leerer Text löscht", async () => {
    const { owners } = build(accounts);
    await owners.record("p1", `* @alice\n${"#".repeat(70_000)}`);
    expect(await owners.areasFor(project, ["a"])).toEqual([]);
    await owners.record("p1", "* @alice");
    expect(await owners.areasFor(project, ["a"])).toHaveLength(1);
    await owners.record("p1", "");
    expect(await owners.areasFor(project, ["a"])).toEqual([]);
  });
});

describe("Owners: Modus", () => {
  it("off: nichts gespeichert, nichts berechnet, kein Abschnitt, keine Anfrage, keine Benachrichtigung", async () => {
    const { owners, setMode, dataDir } = build(accounts, { mode: "off", plans: [plan(["docs/x.md"])] });
    await owners.record("p1", CODEOWNERS);
    setMode("route");
    expect(await owners.areasFor(project, ["docs/x.md"])).toEqual([]); // nie gespeichert
    await owners.record("p1", CODEOWNERS);
    setMode("off");
    expect(await owners.areasFor(project, ["docs/x.md"])).toEqual([]);
    expect(await owners.planSection(project, plan(["docs/x.md"]))).toBe("");
    expect(await owners.viewFor(task)).toBeUndefined();
    expect(await owners.noteFor(task)).toBeUndefined();
    const comment = vi.fn(async () => {});
    expect(await owners.requestReview(task, project, { comment }, { number: 1 }, (t) => t)).toBe(false);
    expect(comment).not.toHaveBeenCalled();
    expect(dataDir).toBeTruthy();
  });

  it("info: Abschnitt nennt die Zuständigen ohne Erwähnung, keine Review-Anfrage, keine Benachrichtigung", async () => {
    const { owners } = build(accounts, { mode: "info", plans: [plan(["docs/x.md"])] });
    await owners.record("p1", CODEOWNERS);
    const section = await owners.planSection(project, plan(["docs/x.md"]));
    expect(section).toContain("`/docs/`: `docs-owner`");
    expect(section).not.toContain("@");
    expect(await owners.viewFor(task)).toHaveLength(1);
    const comment = vi.fn(async () => {});
    expect(await owners.requestReview(task, project, { comment }, { number: 1 }, (t) => t)).toBe(false);
    expect(comment).not.toHaveBeenCalled();
    expect(await owners.noteFor(task)).toBeUndefined();
  });

  it("route: Freigabe-Hinweis erwähnt nur zugeordnete Zuständige mit plan.approve, Rechte bleiben unberührt", async () => {
    const { owners } = build(accounts);
    await owners.record("p1", CODEOWNERS);
    const section = await owners.planSection(project, plan(["src/a.ts", "docs/x.md"]));
    expect(section).toContain("Freigabe zusätzlich angefragt bei: @alice @docs-owner");
    expect(section).not.toContain("@BOB"); // ohne plan.approve
    expect(section).not.toContain("@nobody"); // kein Konto
    expect(section).not.toContain("@dup");
    expect(section).not.toContain("@everyone");
    const areas = await owners.areasFor(project, ["src/a.ts"]);
    expect(owners.mentionsOf(areas, "canApprove")).toEqual(["alice"]);
  });

  it("route: höchstens 5 Erwähnungen", async () => {
    const many: Record<string, Account> = {};
    const logins = Array.from({ length: 9 }, (_, i) => `user${i}`);
    for (const l of logins) many[l] = { userId: `u-${l}`, approve: true, review: true };
    const { owners } = build(many);
    await owners.record("p1", `* ${logins.map((l) => `@${l}`).join(" ")}`);
    const areas = await owners.areasFor(project, ["a"]);
    expect(owners.mentionsOf(areas, "canApprove")).toHaveLength(MAX_MENTIONS);
    expect((await owners.planSection(project, plan(["a"]))).match(/@user\d/g)).toHaveLength(MAX_MENTIONS);
  });

  it("route: Hinweise für Benachrichtigungen nennen Namen ohne Erwähnung", async () => {
    const { owners } = build(accounts, { plans: [plan(["docs/x.md"])] });
    await owners.record("p1", CODEOWNERS);
    expect(await owners.noteFor(task)).toBe("Zuständig: docs-owner");
  });
});

describe("Owners: Review-Anfrage am Pull Request", () => {
  it("einmal je PR (auch nach Neustart), nur Zuständige mit Recht, Dateien aus dem PR", async () => {
    const b = build(accounts);
    await b.owners.record("p1", CODEOWNERS);
    const comment = vi.fn(async () => {});
    const scm = { comment, listPullRequestFiles: vi.fn(async () => ["src/a.ts", "docs/x.md"]) };
    expect(await b.owners.requestReview(task, project, scm, { number: 7 }, (t) => `${t}\n<!--m-->`)).toBe(true);
    expect(comment).toHaveBeenCalledTimes(1);
    const body = (comment.mock.calls[0] as unknown as [string, number, string])[2];
    expect(body).toContain("@alice @BOB @docs-owner"); // Reihenfolge der Bereiche, Login wie in der Datei geschrieben
    expect(body).not.toContain("@nobody");
    expect(body).not.toContain("@everyone");
    expect(body).toContain("<!--m-->");
    // zweiter Aufruf: nichts
    expect(await b.owners.requestReview(task, project, scm, { number: 7 }, (t) => t)).toBe(false);
    // Neustart: neue Instanz liest dieselbe Datei
    const again = new Owners({ ...(b.owners as unknown as { deps: ConstructorParameters<typeof Owners>[0] }).deps });
    expect(await again.requestReview(task, project, scm, { number: 7 }, (t) => t)).toBe(false);
    expect(comment).toHaveBeenCalledTimes(1);
    // anderer PR: neue Anfrage
    expect(await again.requestReview(task, project, scm, { number: 8 }, (t) => t)).toBe(true);
  });

  it("fällt auf die Dateien des Plans zurück, wenn der PR-Stand nicht lesbar ist, und kommentiert ohne Zuständige mit Konto nichts", async () => {
    const b = build(accounts, { plans: [plan(["docs/x.md"])] });
    await b.owners.record("p1", CODEOWNERS);
    const comment = vi.fn(async () => {});
    const scm = { comment, listPullRequestFiles: async () => { throw new Error("nein"); } };
    expect(await b.owners.requestReview(task, project, scm, { number: 1 }, (t) => t)).toBe(true);
    expect((comment.mock.calls[0] as unknown as [string, number, string])[2]).toContain("@docs-owner");
    const none = build({}, { plans: [plan(["docs/x.md"])] });
    await none.owners.record("p1", CODEOWNERS);
    const c2 = vi.fn(async () => {});
    expect(await none.owners.requestReview(task, project, { comment: c2 }, { number: 1 }, (t) => t)).toBe(false);
    expect(c2).not.toHaveBeenCalled();
  });

  it("scheitert der Kommentar, bleibt der PR unvermerkt (nächster Versuch)", async () => {
    const b = build(accounts, { plans: [plan(["docs/x.md"])] });
    await b.owners.record("p1", CODEOWNERS);
    const comment = vi.fn().mockRejectedValueOnce(new Error("503")).mockResolvedValue(undefined);
    await expect(b.owners.requestReview(task, project, { comment }, { number: 1 }, (t) => t)).rejects.toThrow("503");
    expect(await b.owners.requestReview(task, project, { comment }, { number: 1 }, (t) => t)).toBe(true);
  });
});

describe("Plan-Kommentar", () => {
  it("enthält den Abschnitt nur, wenn er geliefert wird", () => {
    const p = plan(["docs/x.md"]);
    expect(planComment(p, task, "http://w")).not.toContain("Zuständige");
    expect(planComment(p, task, "http://w", false, "", false, "", [], "### Zuständige (CODEOWNERS)\n\n- `/docs/`: `a`")).toContain("### Zuständige (CODEOWNERS)");
  });
});

describe("API und Einstellung", () => {
  it("owners.mode: Standard aus, ungültiger Wert abgelehnt; GET /api/tasks/:id ohne owners bei off", async () => {
    const h = await setup();
    const p = await h.project();
    const get = await h.api<{ settings: { key: string; value: string }[] }>("GET", `/api/projects/${p.id}/settings`);
    expect(get.json.settings.find((s) => s.key === "owners.mode")).toMatchObject({ value: "off" });
    const bad = await h.api<{ error: { message: string } }>("PATCH", `/api/projects/${p.id}/settings`, { "owners.mode": "alle" });
    expect(bad.status).toBe(400);
    expect(bad.json.error.message).toContain("owners.mode muss off, info oder route sein");
    const t = await h.api<{ id: string }>("POST", "/api/tasks", { projectId: p.id, title: "x", body: "y" });
    const view = await h.api<Record<string, unknown>>("GET", `/api/tasks/${t.json.id}`);
    expect(view.json).not.toHaveProperty("owners");
    const on = await h.api("PATCH", `/api/projects/${p.id}/settings`, { "owners.mode": "info" });
    expect(on.status).toBe(200);
    const view2 = await h.api<Record<string, unknown>>("GET", `/api/tasks/${t.json.id}`);
    expect(view2.json["owners"]).toEqual([]); // kein Plan, keine CODEOWNERS
  });
});
