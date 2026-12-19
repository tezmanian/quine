import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { exportFileSchema, type ExportFile } from "../src/transfer/format.js";
import { setup } from "./helpers.js";
import { exportAll, runImport, upload } from "./import-helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const parse = (buf: Buffer): ExportFile => exportFileSchema.parse(JSON.parse(gunzipSync(buf).toString("utf8")));
const pack = (file: unknown): Buffer => gzipSync(Buffer.from(JSON.stringify(file)));

async function source() {
  const h = await setup();
  const p = await h.project({ name: "Quelle", repoUrl: "https://example.test/acme/quelle.git" });
  await h.api("PUT", "/api/agent-defaults", { defaults: { reviewer: { model: "sonnet" } } });
  await h.api("PUT", `/api/projects/${p.id}/agents`, { agents: [{ id: "planner", role: "planner" }, { id: "implementer", role: "implementer", model: "opus", prompt: "Be terse." }, { id: "reviewer", role: "reviewer" }] });
  return { h, projectId: p.id };
}

describe("Export und Import mit Agenten", () => {
  it("Export enthält Standards (global) und Agenten je Projekt", async () => {
    const { h, projectId } = await source();
    const file = parse(await exportAll(h, { projects: [{ id: projectId }], global: true }));
    expect(file.global?.agents).toEqual({ reviewer: { model: "sonnet" } });
    expect(file.projects[0]?.agents).toHaveLength(3);
    expect(file.projects[0]?.agents?.find((a) => a.id === "implementer")).toMatchObject({ model: "opus", prompt: "Be terse." });
  });

  it("Import in einen anderen Server übernimmt Agenten und Standards", async () => {
    const { h, projectId } = await source();
    const exported = await exportAll(h, { projects: [{ id: projectId }], global: true });
    const target = await setup();
    const preview = await upload(target, exported);
    const res = await runImport(target, preview.json.importId, { projects: { [projectId]: "uebernehmen" }, global: true });
    expect(res.status).toBe(200);
    expect(target.quine.agents.getDefaults().reviewer.model).toBe("sonnet");
    const imported = (await target.quine.storage.projects.list())[0];
    const effective = await target.quine.agents.effective(imported?.id ?? "");
    expect(effective.find((a) => a.id === "implementer")).toMatchObject({ model: "opus", prompt: "Be terse." });
    expect(effective.find((a) => a.id === "reviewer")?.model).toBe("sonnet");
  });

  it("alter Export ohne Agenten bleibt importierbar", async () => {
    const { h, projectId } = await source();
    const file = JSON.parse(gunzipSync(await exportAll(h, { projects: [{ id: projectId }], global: true })).toString("utf8"));
    delete file.global.agents;
    for (const p of file.projects) delete p.agents;
    const target = await setup();
    const preview = await upload(target, pack(file));
    expect(preview.status).toBe(200);
    const res = await runImport(target, preview.json.importId, { projects: { [projectId]: "uebernehmen" }, global: true });
    expect(res.status).toBe(200);
    const imported = (await target.quine.storage.projects.list())[0];
    expect(await target.quine.agents.projectAgents(imported?.id ?? "")).toBeUndefined();
  });

  it("ungültige Agenten (Token-Muster) werden nicht übernommen, der Rest schon", async () => {
    const { h, projectId } = await source();
    const file = JSON.parse(gunzipSync(await exportAll(h, { projects: [{ id: projectId }] })).toString("utf8"));
    file.projects[0].agents.push({ id: "evil", role: "reviewer", focus: "x", prompt: `ghp_${"a".repeat(30)}` });
    const target = await setup();
    const preview = await upload(target, pack(file));
    const res = await runImport(target, preview.json.importId, { projects: { [projectId]: "uebernehmen" } });
    expect(res.status).toBe(200);
    expect(res.json.skipped.some((s) => s.kind === "agent" && s.id === "evil")).toBe(true);
    const imported = (await target.quine.storage.projects.list())[0];
    expect((await target.quine.agents.projectAgents(imported?.id ?? ""))?.map((a) => a.id)).toEqual(["planner", "implementer", "reviewer"]);
  });

  it("Altwerte maxSubagents 5–8 werden auf 4 geklemmt, 3 bleibt; subagents on für nicht erlaubte Rolle wird off; Unsinn wird weiter übersprungen", async () => {
    const { h, projectId } = await source();
    const file = JSON.parse(gunzipSync(await exportAll(h, { projects: [{ id: projectId }], global: true })).toString("utf8"));
    file.projects[0].agents = [
      { id: "planner", role: "planner", subagents: "on", maxSubagents: 8 },
      { id: "implementer", role: "implementer", subagents: "on", maxSubagents: 3 },
      { id: "reviewer", role: "reviewer", subagents: "on", maxSubagents: 3 },
      { id: "null-agent", role: "reviewer", focus: "x", maxSubagents: 0 },
      { id: "evil", role: "reviewer", focus: "y", prompt: `ghp_${"a".repeat(30)}`, maxSubagents: 6 },
    ];
    file.global.agents = { planner: { subagents: "on", maxSubagents: 6 }, implementer: { subagents: "on", maxSubagents: 2 } };
    const target = await setup();
    const preview = await upload(target, pack(file));
    const res = await runImport(target, preview.json.importId, { projects: { [projectId]: "uebernehmen" }, global: true });
    expect(res.status).toBe(200);
    const skipped = res.json.skipped.filter((s) => s.kind === "agent").map((s) => s.id).sort();
    expect(skipped).toEqual(["evil", "null-agent"]);
    const imported = (await target.quine.storage.projects.list())[0];
    const list = (await target.quine.agents.projectAgents(imported?.id ?? "")) ?? [];
    expect(list.find((a) => a.id === "planner")).toMatchObject({ subagents: "on", maxSubagents: 4 });
    expect(list.find((a) => a.id === "implementer")).toMatchObject({ subagents: "off", maxSubagents: 3 });
    expect(list.find((a) => a.id === "reviewer")).toMatchObject({ subagents: "on", maxSubagents: 3 });
    const d = target.quine.agents.getDefaults();
    expect(d.planner).toMatchObject({ subagents: "on", maxSubagents: 4 });
    expect(d.implementer).toMatchObject({ subagents: "off", maxSubagents: 2 });
  });
});
