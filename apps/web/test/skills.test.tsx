// @vitest-environment jsdom
import { createElement, act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import { ServerError } from "@/lib/server-client";
import { MAX_UPLOAD_BYTES, canApply, diffLineKind, formatBytes, gitFormProblem, shortCommit, uploadProblem, type SkillPreview, type SkillSummary } from "@/lib/skills";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ uploadSkill: vi.fn(), addSkillFromGit: vi.fn(), previewSkillUpdate: vi.fn(), applySkillUpdate: vi.fn(), deleteSkill: vi.fn(), deleteSkillStand: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn(() => { throw Object.assign(new Error("redirect"), { digest: "NEXT_REDIRECT" }); }) }));
vi.mock("next/link", () => ({ default: (p: { href: string; children: unknown }) => createElement("a", { href: p.href }, p.children as never) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => ({ get: () => null }) }));
vi.mock("@/lib/api", () => api);

const actions = await import("@/app/actions");
const { SkillsBoard } = await import("@/components/skills-board");
const { SkillDiffView, SkillUpdate } = await import("@/components/skill-update-diff");

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

const skill = (over: Partial<SkillSummary> = {}): SkillSummary => ({ name: "demo", description: "Macht etwas", source: "upload", stand: "0123456789abcdef", scripts: false, files: 2, bytes: 2048, addedBy: "ada", addedAt: "2026-12-11T10:00:00Z", stands: 1, ...over });
const preview = (over: Partial<SkillPreview> = {}): SkillPreview => ({
  upToDate: false, name: "demo", currentCommit: "a".repeat(40), commit: "b".repeat(40), stand: "fedcba9876543210",
  check: { ok: true, errors: [] }, diff: { added: [], changed: ["SKILL.md"], removed: [], newScripts: [], text: [{ path: "SKILL.md", lines: ["- eins", "+ zwei"] }], truncated: false }, token: "tok", ...over,
});

beforeEach(() => Object.values(api).forEach((m) => m.mockReset()));

describe("lib/skills", () => {
  it("uploadProblem: Endung und Größe", () => {
    expect(uploadProblem(undefined)).toBe("missing");
    expect(uploadProblem({ name: "a.zip", size: 0 })).toBe("missing");
    expect(uploadProblem({ name: "a.tar", size: 10 })).toBe("notZip");
    expect(uploadProblem({ name: "A.ZIP", size: MAX_UPLOAD_BYTES + 1 })).toBe("tooLarge");
    expect(uploadProblem({ name: "a.zip", size: 10 })).toBeUndefined();
  });
  it("gitFormProblem: nur https ohne Zugangsdaten, einfacher Ref und Unterordner", () => {
    const ok = { url: "https://github.com/a/b.git", ref: "main", subdir: "skills/x" };
    expect(gitFormProblem(ok)).toBeUndefined();
    expect(gitFormProblem({ ...ok, ref: "", subdir: "" })).toBeUndefined();
    for (const url of ["http://x.org/a", "ssh://x.org/a", "https://u:p@x.org/a", "/tmp/repo", "", "https://x.org/a?x=1"]) expect(gitFormProblem({ ...ok, url }), url).toBe("url");
    for (const ref of ["--upload-pack=x", "a..b", "a b"]) expect(gitFormProblem({ ...ok, ref }), ref).toBe("ref");
    for (const subdir of ["../x", "/abs", "a/./b", "a\\b"]) expect(gitFormProblem({ ...ok, subdir }), subdir).toBe("subdir");
  });
  it("Hilfen: Größe, Commit, Diff-Zeilen", () => {
    expect(formatBytes(12)).toBe("12 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(shortCommit("abcdef0123456789")).toBe("abcdef01");
    expect([diffLineKind("+ a"), diffLineKind("- a"), diffLineKind("(Binärdatei)")]).toEqual(["add", "del", "ctx"]);
  });
  it("canApply: nur mit Token, bestandener Prüfung und Bestätigung; neue Skripte brauchen eine eigene", () => {
    expect(canApply(preview(), true, false)).toBe(true);
    expect(canApply(preview(), false, false)).toBe(false);
    expect(canApply(undefined, true, true)).toBe(false);
    expect(canApply(preview({ check: { ok: false, errors: ["x"] } }), true, true)).toBe(false);
    expect(canApply(preview({ upToDate: true }), true, true)).toBe(false);
    const { token: _t, ...noToken } = preview();
    expect(canApply(noToken, true, true)).toBe(false);
    const withScripts = preview({ diff: { ...preview().diff, newScripts: ["run.sh"] } });
    expect(canApply(withScripts, true, false)).toBe(false);
    expect(canApply(withScripts, true, true)).toBe(true);
  });
});

describe("Server Actions", () => {
  it("Upload: ohne Datei oder falsche Endung gar nicht erst zum Server", async () => {
    expect((await actions.uploadSkillAction(undefined, form({}))).ok).toBe(false);
    const f = new FormData();
    f.set("file", new File(["x"], "skill.txt"));
    expect(await actions.uploadSkillAction(undefined, f)).toMatchObject({ ok: false });
    expect(api.uploadSkill).not.toHaveBeenCalled();
  });
  it("Upload: schickt das Zip als Strom und meldet Skripte", async () => {
    api.uploadSkill.mockResolvedValue({ name: "demo", stand: "x", created: true, scripts: true });
    const f = new FormData();
    f.set("file", new File([new Uint8Array([1, 2, 3])], "demo.zip"));
    const r = await actions.uploadSkillAction(undefined, f);
    expect(api.uploadSkill).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ ok: true, name: "demo" });
    expect(r.message).toContain("Skripte");
  });
  it("Git: ungültige URL nicht gesendet; gültige mit Ref und Unterordner", async () => {
    expect((await actions.addSkillGitAction(undefined, form({ url: "http://x.org/a" }))).ok).toBe(false);
    expect(api.addSkillFromGit).not.toHaveBeenCalled();
    api.addSkillFromGit.mockResolvedValue({ name: "demo", stand: "x", commit: "c", created: true, scripts: false });
    await actions.addSkillGitAction(undefined, form({ url: "https://github.com/a/b.git", ref: "main", subdir: "s" }));
    expect(api.addSkillFromGit).toHaveBeenCalledWith({ url: "https://github.com/a/b.git", ref: "main", subdir: "s" });
  });
  it("Update: Vorschau ändert nichts; Übernahme nur mit Bestätigung, Token und Commit gehen unverändert zum Server", async () => {
    api.previewSkillUpdate.mockResolvedValue(preview());
    expect(await actions.previewSkillUpdateAction(undefined, form({ name: "demo" }))).toMatchObject({ ok: true, preview: { token: "tok" } });
    expect(api.applySkillUpdate).not.toHaveBeenCalled();
    expect((await actions.applySkillUpdateAction(undefined, form({ name: "demo", token: "tok", commit: "b".repeat(40) }))).ok).toBe(false);
    expect((await actions.applySkillUpdateAction(undefined, form({ name: "demo", token: "tok", commit: "b".repeat(40), confirm: "yes", scripts: "required" }))).ok).toBe(false);
    expect(api.applySkillUpdate).not.toHaveBeenCalled();
    api.applySkillUpdate.mockResolvedValue({ name: "demo", stand: "s", commit: "b".repeat(40) });
    const r = await actions.applySkillUpdateAction(undefined, form({ name: "demo", token: "tok", commit: "b".repeat(40), confirm: "yes" }));
    expect(r.ok).toBe(true);
    expect(api.applySkillUpdate).toHaveBeenCalledWith("demo", { token: "tok", commit: "b".repeat(40) });
  });
  it("Fehler des Servers (409 beim Löschen) kommen als Text", async () => {
    api.deleteSkill.mockRejectedValue(new ServerError(409, "skill_in_use", "Der Skill wird noch von Agenten genannt: global/implementer"));
    const r = await actions.deleteSkillAction(undefined, form({ name: "demo" }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("global/implementer");
  });
});

describe("Komponenten", () => {
  let host: HTMLElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  const mount = async (el: ReactElement) => {
    await act(async () => {
      root.render(createElement(I18nProvider, { locale: "de", catalog: getCatalog("de"), children: el }));
    });
  };

  it("Liste: Name, Quelle, Stand/Commit, Skripte-Kennzeichen; leere Sammlung; beide Formulare", async () => {
    await mount(createElement(SkillsBoard, { skills: [skill(), skill({ name: "git-skill", source: "git", git: { url: "https://x.org/r.git", commit: "a".repeat(40) }, scripts: true })] }));
    expect(host.querySelector('[data-testid="skill-row-demo"]')?.textContent).toContain("Upload");
    expect(host.querySelector('[data-testid="skill-row-demo"] [data-testid="scripts-badge"]')).toBeNull();
    const g = host.querySelector('[data-testid="skill-row-git-skill"]');
    expect(g?.textContent).toContain("aaaaaaaa");
    expect(g?.querySelector('[data-testid="scripts-badge"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="skill-upload-form"] input[type=file]')).not.toBeNull();
    expect(host.querySelector<HTMLInputElement>('[data-testid="skill-git-url"]')?.type).toBe("url");
    await mount(createElement(SkillsBoard, { skills: [] }));
    expect(host.querySelector('[data-testid="skills-empty"]')).not.toBeNull();
  });

  it("Diff-Ansicht: Dateiliste, Textdiff, Hinweis auf neue Skripte und fehlgeschlagene Prüfung", async () => {
    const p = preview({ diff: { added: ["run.sh"], changed: ["SKILL.md"], removed: ["old.md"], newScripts: ["run.sh"], text: [{ path: "SKILL.md", lines: ["- eins", "+ zwei"] }], truncated: true } });
    await mount(createElement(SkillDiffView, { preview: p }));
    expect(host.querySelector('[data-testid="diff-added"]')?.textContent).toContain("run.sh");
    expect(host.querySelector('[data-testid="diff-removed"]')?.textContent).toContain("old.md");
    expect(host.querySelector('[data-testid="diff-new-scripts"]')?.textContent).toContain("run.sh");
    expect(host.querySelector('[data-testid="diff-file-SKILL.md"]')?.textContent).toContain("+ zwei");
    expect(host.textContent).toContain("gekürzt");
    await mount(createElement(SkillDiffView, { preview: preview({ check: { ok: false, errors: ["SKILL.md fehlt"] } }) }));
    expect(host.querySelector('[data-testid="diff-check-failed"]')?.textContent).toContain("SKILL.md fehlt");
  });

  it("Update-Dialog: ohne Vorschau kein Übernehmen-Knopf", async () => {
    await mount(createElement(SkillUpdate, { name: "demo", currentCommit: "a".repeat(40) }));
    expect(host.querySelector('[data-testid="skill-preview"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="skill-apply"]')).toBeNull();
  });
});

describe("skillsSummary mit dem Abgleich der Sammlung", () => {
  it("Quelle und Verfügbarkeit je Eintrag aus items; Konflikt gekennzeichnet; Repo ohne Job bleibt unbekannt", async () => {
    const { skillsSummary } = await import("@/lib/agents");
    const check = {
      available: ["a"], missing: [], known: true,
      items: [{ name: "a", source: "repo" as const, available: true, conflict: true }, { name: "b", source: "quine" as const, stand: "s", available: true }, { name: "c", source: "quine" as const, available: false }],
    };
    const s = skillsSummary("a, quine:b, quine:c", check, ["a"]);
    expect(s.entries.map((e) => [e.name, e.source, e.status, e.conflict ?? false])).toEqual([["a", "repo", "available", true], ["b", "quine", "available", false], ["c", "quine", "missing", false]]);
    const unknownRepo = skillsSummary("x, quine:b", { available: [], missing: [], known: false, items: [{ name: "x", source: "quine", available: false }, { name: "b", source: "quine", stand: "s", available: true }] }, []);
    expect(unknownRepo.entries.map((e) => e.status)).toEqual(["unknown", "available"]);
  });
});
