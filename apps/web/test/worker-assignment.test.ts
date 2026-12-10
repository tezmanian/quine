import { renderToReadableStream } from "react-dom/server";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { parseInput } from "@/lib/settings-form";
import { fieldFromDef } from "@/lib/settings-form";
import { projectRows, workerRows } from "@/lib/settings-page";
import type { ProjectSettingEntry, SettingsView } from "@/lib/types";
import { assignmentHint, joinSelection, parseWorkerLines, splitSelection, toWorkerLines, validateWorkerLines, workerProjects } from "@/lib/worker-assignment";
import { ctxDe, tDe, tEn } from "./helpers/i18n";

vi.mock("@/i18n/server", async () => {
  const { ctxDe: c } = await import("./helpers/i18n");
  return { getT: async () => c };
});
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: unknown }) => createElement("a", { href, ...rest }, children as never) }));
vi.mock("@/components/net-check-button", () => ({ NetCheckButton: () => null }));
vi.mock("@/components/worker-concurrency-form", () => ({ WorkerConcurrencyForm: () => null }));
vi.mock("@/components/job-runtime", () => ({ JobRuntime: () => null }));

const { WorkerAssignmentHint } = await import("@/components/worker-assignment-hint");
const { WorkerList } = await import("@/components/worker-list");
/** Rendert auch verschachtelte async-Komponenten (Stream bis zum Ende lesen) */
const html = async (node: Promise<unknown>): Promise<string> => {
  const stream = await renderToReadableStream((await node) as never);
  await stream.allReady;
  return new Response(stream).text();
};

const def = { key: "workers.allowed", scope: "project", label: "Erlaubte Worker", description: "d", section: "workers", type: "string", default: "", maxLength: 5200, multiline: true, format: "worker-list" } as const;

describe("Zeilenliste ↔ Auswahl", () => {
  it("parst und schreibt Zeilen: trimmen, leere und doppelte weg", () => {
    expect(parseWorkerLines(" a \r\n\nb\na\n")).toEqual(["a", "b"]);
    expect(toWorkerLines(["a", " b ", "a", ""])).toBe("a\nb");
  });

  it("Auswahl: gemeldete Worker angehakt, Rest als freie Eingabe; zurück zur Zeilenliste", () => {
    const { choices, extra } = splitSelection("stark\nneu-1\nklein", ["klein", "stark", "andere"]);
    expect(choices).toEqual([
      { id: "klein", checked: true, reported: true },
      { id: "stark", checked: true, reported: true },
      { id: "andere", checked: false, reported: true },
    ]);
    expect(extra).toBe("neu-1");
    expect(joinSelection(["stark"], "neu-1\n\nneu-2\nstark")).toBe("stark\nneu-1\nneu-2");
    expect(joinSelection([], "")).toBe("");
  });
});

describe("Prüfung der Kennungen", () => {
  it("gleiche Regeln wie der Server: Zeilennummer in der Meldung", () => {
    expect(validateWorkerLines("a\n\nb-1_X", tDe)).toBeNull();
    expect(validateWorkerLines("a\n\nschlecht kennung", tDe)).toContain("Zeile 3");
    expect(validateWorkerLines("x".repeat(101), tDe)).toContain("Zeile 1");
    expect(validateWorkerLines(Array.from({ length: 51 }, (_, i) => `w${i}`).join("\n"), tEn)).toContain("50");
  });

  it("parseInput: leer = zurücksetzen, ungültig = Fehler, gültig = Text", () => {
    const field = fieldFromDef(def, tDe);
    expect(parseInput(field, "  \n", tDe)).toEqual({ ok: true, value: null });
    expect(parseInput(field, "a\r\nb", tDe)).toEqual({ ok: true, value: "a\nb" });
    const bad = parseInput(field, "a\nb c", tDe);
    expect(bad.ok).toBe(false);
  });

  it("projectRows gibt die bekannten Worker nur der Zeile mit worker-list", () => {
    const entry = { ...def, value: "", source: "default", own: null, global: null } as unknown as ProjectSettingEntry;
    const rows = projectRows([entry], "workers", ctxDe as never, ["a", "b"]);
    expect(rows[0]?.knownWorkers).toEqual(["a", "b"]);
  });
});

describe("Hinweis und Zuordnung", () => {
  it("Hinweistext nennt die Kennungen; nichts bei Zuweisung leer oder erreichbar", () => {
    expect(assignmentHint({ allowed: ["w1", "w2"], reachable: false }, tDe)).toContain("Kein zugewiesener Worker erreichbar: w1, w2");
    expect(assignmentHint({ allowed: ["w1"], reachable: false }, tEn)).toContain("w1");
    expect(assignmentHint({ allowed: ["w1"], reachable: true }, tDe)).toBeUndefined();
    expect(assignmentHint({ allowed: [], reachable: false }, tDe)).toBeUndefined();
    expect(assignmentHint(undefined, tDe)).toBeUndefined();
  });

  it("Zuordnung Worker → Projekte mit Namen, sortiert; unbekannte Projekte entfallen", () => {
    const projects = [{ id: "p1", name: "Zeta" }, { id: "p2", name: "Alpha" }];
    expect(workerProjects({ w1: ["p1", "p2", "weg"], w2: ["p1"] }, projects)).toEqual({ w1: [{ id: "p2", name: "Alpha" }, { id: "p1", name: "Zeta" }], w2: [{ id: "p1", name: "Zeta" }] });
    expect(workerProjects(undefined, projects)).toEqual({});
  });

  it("Hinweis auf der Projekt- und Aufgabenseite mit eigener testid", async () => {
    const a = { allowed: ["w1"], reachable: false };
    expect(await html(WorkerAssignmentHint({ assignment: a, scope: "project" }))).toContain('data-testid="project-worker-assignment-hint"');
    expect(await html(WorkerAssignmentHint({ assignment: a, scope: "task" }))).toContain("Kein zugewiesener Worker erreichbar: w1");
    expect(await html(WorkerAssignmentHint({ assignment: { allowed: ["w1"], reachable: true }, scope: "task" }))).toBe("");
  });
});

describe("Seite Worker", () => {
  const view = {
    registry: [],
    workerConcurrency: { ui: {}, default: 1, min: 1, max: 8 },
    workers: [
      { workerId: "starker-server", reportedAt: "2026-12-10T10:00:00.000Z", reachable: true, effective: { "worker.concurrency": { value: 1, source: "default" }, "agent.timeoutMs": { value: 1, source: "default" } }, jobs: [], concurrencyUi: null },
      { workerId: "worker-0123abcd", reportedAt: "2026-12-10T10:00:00.000Z", reachable: true, effective: { "worker.concurrency": { value: 1, source: "default" }, "agent.timeoutMs": { value: 1, source: "default" } }, jobs: [], concurrencyUi: null },
    ],
  } as unknown as SettingsView;

  it("zeigt je Worker die zuweisenden Projekte als Links, Hinweis bei Zufallskennung und nie gemeldete Kennungen", async () => {
    const assigned = workerProjects({ "starker-server": ["p1"], "worker-0123abcd": ["p1"], "nie-gemeldet": ["p2"] }, [{ id: "p1", name: "Groß" }, { id: "p2", name: "Test-Repo" }]);
    const out = await html(WorkerList({ rows: workerRows(view, ctxDe as never), infos: [], nets: {}, assigned }));
    expect(out).toContain('href="/projects/p1"');
    expect(out).toContain("Groß");
    expect(out).toContain('data-testid="worker-random-id-hint"');
    expect(out.match(/worker-random-id-hint/g)).toHaveLength(1);
    expect(out).toContain('data-testid="worker-silent-nie-gemeldet"');
    expect(out).toContain("Test-Repo");
  });

  it("ohne Zuweisung: Hinweis „keine ausdrückliche Zuweisung“", async () => {
    const out = await html(WorkerList({ rows: workerRows(view, ctxDe as never), infos: [], nets: {} }));
    expect(out).toContain("Keine ausdrückliche Zuweisung");
    expect(out).not.toContain("worker-random-id-hint");
  });
});
