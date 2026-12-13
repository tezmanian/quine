import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Logger, Task } from "@quine/plugin-sdk";
import type { PrRef } from "./review-diff.js";

/**
 * PR-Gruppe einer Aufgabe (Entscheidung 0039, Baustein B): `<dataDir>/projects/<id>/pr-groups.json`. Je Aufgabe ein Eintrag mit einem
 * PR je geändertem Repo, dem Status der Gruppe und den schon gemergten Mitgliedern. Nur der Server schreibt (atomar, serialisiert).
 * Die Datei enthält nie Zugangsdaten: Die Anmeldung läuft über das SCM-Plugin des Mitglieds.
 */

const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;

export const memberSchema = z
  .object({
    repoId: z.string().regex(/^[a-z0-9-]{1,20}$/),
    repoUrl: z.string().min(1).max(500),
    scmPlugin: z.string().min(1).max(100),
    base: z.string().max(200),
    number: z.number().int().positive(),
    url: z.string().max(1000),
    branch: z.string().min(1).max(300),
    headSha: z.string().regex(/^[0-9a-f]{40,64}$/).optional(),
    mergeOrder: z.number().int().min(0).max(1000).default(0),
    /** Haupt-Repo des Projekts (bei Gleichstand der Reihenfolge zuerst) */
    main: z.boolean().default(false),
  })
  .strict();
export type GroupMember = z.infer<typeof memberSchema>;

export const GROUP_STATUSES = ["open", "merging", "stopped", "merged"] as const;
export type GroupStatus = (typeof GROUP_STATUSES)[number];

const mergedSchema = z.object({ repoId: z.string(), number: z.number().int().positive(), sha: z.string().max(100) }).strict();
export type GroupMerged = z.infer<typeof mergedSchema>;

const entrySchema = z
  .object({
    status: z.enum(GROUP_STATUSES),
    members: z.array(memberSchema).max(6),
    merged: z.array(mergedSchema).max(6).default([]),
    /** Stand der Verlinkung: die PRs (`<repo>#<nr>`, sortiert), für die die Verweis-Kommentare schon stehen */
    linked: z.string().max(500).optional(),
    /** Grund des Stopps (eine Zeile), nur bei `stopped` */
    reason: z.string().max(500).optional(),
    updatedAt: z.string(),
  })
  .strict();
export type GroupEntry = z.infer<typeof entrySchema>;

const fileSchema = z.object({ version: z.literal(1), tasks: z.record(z.string(), entrySchema) });

/** Reihenfolge der Mitglieder: `mergeOrder`, bei Gleichstand das Haupt-Repo zuerst, dann die Repo-ID */
export function orderMembers<T extends { mergeOrder: number; main?: boolean; repoId: string }>(members: readonly T[]): T[] {
  return [...members].sort((a, b) => a.mergeOrder - b.mergeOrder || Number(b.main === true) - Number(a.main === true) || (a.repoId < b.repoId ? -1 : a.repoId > b.repoId ? 1 : 0));
}

/** Schlüssel der Verlinkung: sortierte `<repo>#<nr>` aller Mitglieder; ändert sich ein PR, werden die Verweise neu geschrieben */
export const linkKey = (members: readonly Pick<GroupMember, "repoId" | "number">[]): string => members.map((m) => `${m.repoId}#${m.number}`).sort().join(",");

export class PrGroupStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: { dataDir: string; log: Logger; now?: () => Date }) {}

  private file(projectId: string): string {
    if (!SAFE_ID.test(projectId)) throw new Error("Ungültige Projektkennung");
    return join(this.deps.dataDir, "projects", projectId, "pr-groups.json");
  }

  private async read(projectId: string): Promise<Record<string, GroupEntry>> {
    let text: string;
    const file = this.file(projectId);
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("pr-groups.json konnte nicht gelesen werden; es gilt: keine PR-Gruppen");
      return {};
    }
    try {
      return fileSchema.parse(JSON.parse(text)).tasks;
    } catch {
      this.deps.log.warn("pr-groups.json ist beschädigt und wird ignoriert; es gilt: keine PR-Gruppen");
      return {};
    }
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async write(projectId: string, tasks: Record<string, GroupEntry>): Promise<void> {
    const file = this.file(projectId);
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`, "utf8");
    await rename(tmp, file);
  }

  private async change(task: Pick<Task, "id" | "projectId">, fn: (entry: GroupEntry | undefined) => GroupEntry | undefined): Promise<GroupEntry | undefined> {
    return this.serialize(async () => {
      const tasks = await this.read(task.projectId);
      const next = fn(tasks[task.id]);
      if (next === undefined) {
        if (tasks[task.id] === undefined) return undefined;
        delete tasks[task.id];
      } else {
        tasks[task.id] = { ...next, updatedAt: (this.deps.now?.() ?? new Date()).toISOString() };
      }
      await this.write(task.projectId, tasks);
      return tasks[task.id];
    });
  }

  /** Eintrag der Aufgabe oder `undefined` (Ein-Repo-Projekt oder noch kein PR) */
  async get(task: Pick<Task, "id" | "projectId">): Promise<GroupEntry | undefined> {
    return (await this.read(task.projectId))[task.id];
  }

  /** Neues oder geändertes Mitglied (Schlüssel: Repo-ID); ein gestoppter oder gemergter Eintrag wird dadurch wieder `open`, wenn der PR neu ist */
  upsertMember(task: Pick<Task, "id" | "projectId">, member: GroupMember): Promise<GroupEntry | undefined> {
    const parsed = memberSchema.parse(member);
    return this.change(task, (entry) => {
      const members = [...(entry?.members ?? []).filter((m) => m.repoId !== parsed.repoId), parsed];
      return { status: entry?.status ?? "open", members, merged: entry?.merged ?? [], ...(entry?.reason === undefined ? {} : { reason: entry.reason }), ...(entry?.linked === undefined ? {} : { linked: entry.linked }), updatedAt: "" };
    });
  }

  /** Mitglieder in der Reihenfolge des Merges */
  async ordered(task: Pick<Task, "id" | "projectId">): Promise<GroupMember[]> {
    return orderMembers((await this.get(task))?.members ?? []);
  }

  /** Die offenen (noch nicht gemergten) Mitglieder in der Reihenfolge des Merges */
  async remaining(task: Pick<Task, "id" | "projectId">): Promise<GroupMember[]> {
    const entry = await this.get(task);
    if (!entry) return [];
    const done = new Set(entry.merged.map((m) => m.repoId));
    return orderMembers(entry.members.filter((m) => !done.has(m.repoId)));
  }

  /** Setzt den Status (`merging` vor dem Merge, `open` zum Fortsetzen); ein Stopp-Grund entfällt dabei */
  setStatus(task: Pick<Task, "id" | "projectId">, status: Exclude<GroupStatus, "stopped">): Promise<GroupEntry | undefined> {
    return this.change(task, (entry) => (entry ? { ...entry, status, reason: undefined } : undefined));
  }

  /** Vermerkt ein gemergtes Mitglied; sind alle gemergt, wird die Gruppe `merged` */
  markMerged(task: Pick<Task, "id" | "projectId">, repoId: string, sha: string): Promise<GroupEntry | undefined> {
    return this.change(task, (entry) => {
      if (!entry || !entry.members.some((m) => m.repoId === repoId)) return entry;
      const number = entry.members.find((m) => m.repoId === repoId)?.number ?? 0;
      const merged = [...entry.merged.filter((m) => m.repoId !== repoId), { repoId, number, sha }];
      const all = entry.members.every((m) => merged.some((x) => x.repoId === m.repoId));
      const { reason: _reason, ...rest } = entry;
      void _reason;
      return { ...rest, merged, status: all ? "merged" : "merging" };
    });
  }

  /** Stoppt die Gruppe mit einem Grund (kein Zurückrollen: gemergte Mitglieder bleiben vermerkt) */
  markStopped(task: Pick<Task, "id" | "projectId">, reason: string): Promise<GroupEntry | undefined> {
    return this.change(task, (entry) => (entry ? { ...entry, status: "stopped", reason: reason.replace(/\s+/g, " ").trim().slice(0, 500) } : undefined));
  }

  /** Vermerkt, für welche PRs die Verweis-Kommentare stehen (siehe `linkKey`) */
  markLinked(task: Pick<Task, "id" | "projectId">, key: string): Promise<GroupEntry | undefined> {
    return this.change(task, (entry) => (entry ? { ...entry, linked: key } : undefined));
  }

  /** Alle Mitglieder gemergt */
  async isMerged(task: Pick<Task, "id" | "projectId">): Promise<boolean> {
    const entry = await this.get(task);
    return entry !== undefined && entry.members.length > 0 && entry.members.every((m) => entry.merged.some((x) => x.repoId === m.repoId));
  }

  /** Einträge, die beim Start `merging` waren (der Server wurde mitten im Merge beendet) */
  async interrupted(projectIds: readonly string[]): Promise<{ taskId: string; projectId: string }[]> {
    const out: { taskId: string; projectId: string }[] = [];
    for (const projectId of projectIds) {
      if (!SAFE_ID.test(projectId)) continue;
      for (const [taskId, entry] of Object.entries(await this.read(projectId))) if (entry.status === "merging") out.push({ taskId, projectId });
    }
    return out;
  }

  /** Für `ReviewChanges.group`: die PRs der Gruppe in der Reihenfolge des Merges (ohne bereits gemergte ist es die ganze Gruppe: die Ansicht zeigt alle) */
  async refs(task: Pick<Task, "id" | "projectId">): Promise<PrRef[] | undefined> {
    const members = await this.ordered(task);
    return members.length === 0 ? undefined : members.map((m) => ({ repoId: m.repoId, repoUrl: m.repoUrl, number: m.number, url: m.url, scmPlugin: m.scmPlugin }));
  }
}

/** Ein Mitglied der PR-Gruppe, wie die Aufgabenansicht es zeigt (Baustein C); `ci` und `review` fehlen, wenn der Server sie nicht kennt */
export interface PrGroupMemberView {
  repo: string;
  number: number;
  url: string;
  mergeOrder: number;
  main: boolean;
  merged: boolean;
  /** Nur gespeicherter Stand (rot aus `ci.json`); `undefined` = unbekannt, nie ein erfundenes Grün */
  ci?: "failed";
  /** `done`: Review-Ergebnis für den Kopf liegt vor; `pending`: noch nicht geprüft; fehlt bei ausgeschaltetem Review oder ohne Kopf */
  review?: "done" | "pending";
}

/** Gruppe in der Reihenfolge des Merges als Ansicht; leer = keine Gruppe */
export function groupView(entry: GroupEntry | undefined, extra: { ci?: (m: GroupMember) => "failed" | undefined; review?: (m: GroupMember) => "done" | "pending" | undefined } = {}): { members: PrGroupMemberView[]; status: GroupStatus; reason?: string } | undefined {
  if (entry === undefined || entry.members.length === 0) return undefined;
  const done = new Set(entry.merged.map((m) => m.repoId));
  const members = orderMembers(entry.members).map((m): PrGroupMemberView => {
    const ci = extra.ci?.(m);
    const review = extra.review?.(m);
    return { repo: m.repoId, number: m.number, url: m.url, mergeOrder: m.mergeOrder, main: m.main, merged: done.has(m.repoId), ...(ci ? { ci } : {}), ...(review ? { review } : {}) };
  });
  return { members, status: entry.status, ...(entry.status === "stopped" && entry.reason ? { reason: entry.reason } : {}) };
}
