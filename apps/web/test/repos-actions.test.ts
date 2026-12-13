import { beforeEach, describe, expect, it, vi } from "vitest";

const api = { saveProjectRepos: vi.fn(), checkProjectRepos: vi.fn() };
const revalidatePath = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({ saveProjectRepos: (...a: unknown[]) => api.saveProjectRepos(...a), checkProjectRepos: (...a: unknown[]) => api.checkProjectRepos(...a) }));

const { saveReposAction, checkReposAction } = await import("@/app/actions");
const { ServerError } = await import("@/lib/server-client");

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

beforeEach(() => {
  api.saveProjectRepos.mockReset();
  api.checkProjectRepos.mockReset();
  revalidatePath.mockReset();
});

describe("saveReposAction", () => {
  it("speichert die Liste und lädt die Projektseite neu", async () => {
    api.saveProjectRepos.mockResolvedValue({});
    const r = await saveReposAction(undefined, form({ projectId: "p", repos: JSON.stringify([{ id: "api" }]) }));
    expect(r).toMatchObject({ ok: true });
    expect(api.saveProjectRepos).toHaveBeenCalledWith("p", [{ id: "api" }]);
    expect(revalidatePath).toHaveBeenCalledWith("/projects/p");
  });

  it("ungültiges JSON oder zu viele Repos: kein Aufruf", async () => {
    expect((await saveReposAction(undefined, form({ projectId: "p", repos: "{kaputt" }))).ok).toBe(false);
    expect((await saveReposAction(undefined, form({ projectId: "p", repos: JSON.stringify(Array.from({ length: 6 }, () => ({}))) }))).ok).toBe(false);
    expect(api.saveProjectRepos).not.toHaveBeenCalled();
  });

  it("zeigt die Probleme des Servers (repos_invalid)", async () => {
    api.saveProjectRepos.mockRejectedValue(new ServerError(400, "repos_invalid", "Ungültige Repos", { problems: ["api: ID doppelt"] }));
    const r = await saveReposAction(undefined, form({ projectId: "p", repos: "[]" }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("api: ID doppelt");
  });
});

describe("checkReposAction", () => {
  it("gibt je Repo nur Code und Text zurück; ok nur, wenn alle ok sind", async () => {
    api.checkProjectRepos.mockResolvedValue({ projectId: "p", results: [{ id: "web", ok: true, code: "ok", text: "t", extra: "x" }, { id: "api", ok: false, code: "unreachable", text: "nein" }] });
    const r = await checkReposAction(undefined, form({ projectId: "p", repoId: "" }));
    expect(api.checkProjectRepos).toHaveBeenCalledWith("p", undefined);
    expect(r.ok).toBe(false);
    expect(r.repoChecks).toEqual([{ id: "web", ok: true, code: "ok", text: "t" }, { id: "api", ok: false, code: "unreachable", text: "nein" }]);
  });
});
