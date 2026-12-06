import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import type { EvidenceRecord, Plan, Project, Run, Task } from "@factory/plugin-sdk";
import { createSqliteStorage, type SqliteStorage, type SqliteStorageOptions } from "../src/index.js";

const dirs: string[] = [];
const open: SqliteStorage[] = [];

afterEach(() => {
  for (const s of open.splice(0)) {
    try {
      s.close();
    } catch {
      // schon geschlossen
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "factory-sqlite-"));
  dirs.push(dir);
  return dir;
}

/** Datei-Datenbank im Temp-Ordner (wird nach dem Test entfernt). */
export function tempDbPath(): string {
  return join(tempDir(), "factory.db");
}

/** Geöffneter, migrierter Speicher; wird nach dem Test geschlossen. */
export async function openStorage(options: SqliteStorageOptions = {}): Promise<SqliteStorage> {
  const storage = createSqliteStorage({ path: options.path ?? tempDbPath(), ...options });
  open.push(storage);
  await storage.migrate();
  return storage;
}

/** Wie `openStorage`, aber ohne Migration (Verbindung zu bestehender Datei). */
export function connect(options: SqliteStorageOptions): SqliteStorage {
  const storage = createSqliteStorage(options);
  open.push(storage);
  return storage;
}

export class FakeClock {
  constructor(private ms = Date.parse("2026-12-06T10:00:00.000Z")) {}
  now = (): Date => new Date(this.ms);
  advance(ms: number): void {
    this.ms += ms;
  }
  iso(offsetMs = 0): string {
    return new Date(this.ms + offsetMs).toISOString();
  }
}

export const T0 = "2026-12-06T08:00:00.000Z";

export function project(over: Partial<Project> = {}): Project {
  return {
    id: "00000000-0000-7000-8000-000000000001",
    name: "Testprojekt",
    repoUrl: "https://example.test/repo.git",
    scmPlugin: "@factory/plugin-scm-github",
    automation: "suggest",
    intakeLabel: "factory",
    maxParallelRuns: 2,
    ...over,
  };
}

export function task(over: Partial<Task> = {}): Task {
  return {
    id: "00000000-0000-7000-8000-000000000010",
    projectId: project().id,
    title: "Etwas bauen",
    body: "Ümläute & \"Anführungszeichen\"\nund Zeilenumbruch",
    source: { kind: "tracker", externalId: "42", url: "https://example.test/issues/42" },
    status: "new",
    priority: 1,
    dependsOn: ["00000000-0000-7000-8000-000000000011"],
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

export function plan(over: Partial<Plan> = {}): Plan {
  return {
    id: "00000000-0000-7000-8000-000000000020",
    taskId: task().id,
    summary: "Plan",
    steps: ["a", "b"],
    files: ["src/a.ts"],
    tests: ["test/a.test.ts"],
    risks: [],
    evidenceIds: ["00000000-0000-7000-8000-000000000040"],
    author: { agent: "claude-code" },
    ...over,
  };
}

export function run(over: Partial<Run> = {}): Run {
  return {
    id: "00000000-0000-7000-8000-000000000030",
    taskId: task().id,
    phase: "build",
    agent: "claude-code",
    status: "queued",
    ...over,
  };
}

export function evidence(over: Partial<EvidenceRecord> = {}): EvidenceRecord {
  return {
    id: "00000000-0000-7000-8000-000000000040",
    projectId: project().id,
    claim: "Die API liefert 200",
    source: "https://example.test/api",
    confidence: 0.85,
    coverage: "GET /health",
    limits: "keine Lasttests",
    createdAt: T0,
    ...over,
  };
}

/** Legt Projekt und Aufgabe an, auf die sich die übrigen Datensätze beziehen. */
export async function seedParents(storage: SqliteStorage): Promise<void> {
  await storage.projects.insert(project());
  await storage.tasks.insert(task());
}
