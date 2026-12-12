import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger, Project, Task, TrackerProvider } from "@quine/plugin-sdk";
import { SYSTEM_AUDIT_ACTOR, type AuditInput } from "./audit-log.js";
import { trackerProjectFromRepoUrl } from "./intake.js";
import { REGISTRY, type BoolSettingDef, type SettingsService } from "./settings.js";
import { auditedTrackerExtensions, sanitizeLine, sanitizeName, type CapabilityCache } from "./tracker-extensions.js";

/**
 * Ticket-Typ (Bug, Feature, Task, …): Hat ein Ticket keinen Typ, bestimmt der Planer ihn (`kind` in `plan.json`) und der Server setzt ihn
 * nach dem ersten gültigen Plan im Ticketsystem (`tickets.setType`, je Projekt, Standard aus). Ein vorhandener Typ wird nie überschrieben:
 * er wird direkt vor dem Setzen noch einmal gelesen. Höchstens ein Versuch je Aufgabe. Jeder Fehler wird nur geloggt, nie geworfen.
 *
 * Der Typ liegt je Aufgabe in `<dataDir>/ticket-kinds.json` (Version 1, atomar geschrieben wie `review-stats.json`), weil `Task` im SDK kein
 * Typfeld hat. Nur der Server schreibt die Datei. Die Web-UI zeigt den Typ als Chip, `scm.branchTemplate` kennt ihn als `{{ kind }}`.
 */

const entrySchema = z.object({
  kind: z.string().optional(),
  /** `tracker`: Der Typ war schon im Ticket (auch von Menschen gesetzt); `quine`: Quine hat ihn gesetzt */
  source: z.enum(["tracker", "quine"]).optional(),
  attempted: z.boolean().default(false),
  /** Der Typ des Tickets wurde schon einmal gelesen (auch bei ausgeschalteter Einstellung; nur Lesen) */
  checked: z.boolean().optional(),
  /** Vermerk, warum nichts gesetzt wurde (z. B. unbekannter Typ) */
  note: z.string().optional(),
  at: z.string().optional(),
});
const stateSchema = z.object({ version: z.literal(1).default(1), tasks: z.record(entrySchema).default({}) });
type State = z.infer<typeof stateSchema>;
export type TicketKindEntry = z.infer<typeof entrySchema>;

export const MAX_KIND = 50;
export const MAX_KIND_REASON = 300;

/** Vorschläge des Planers, wenn der Server die Typen des Repos nicht kennt */
export const DEFAULT_KINDS: readonly string[] = ["bug", "feature", "task"];

const SETTING = REGISTRY.find((e): e is BoolSettingDef => e.key === "tickets.setType" && e.type === "bool");

export interface TicketKindsDeps {
  settings: Pick<SettingsService, "resolve">;
  trackers: { get(name: string): TrackerProvider | undefined };
  projectOf: (projectId: Id) => Promise<Project | undefined>;
  audit: { record(input: AuditInput): Promise<void> };
  cache: CapabilityCache;
  dataDir: string;
  now: () => Date;
  log: Logger;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0]?.slice(0, 300) ?? "";

export class TicketKinds {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: TicketKindsDeps) {
    this.file = join(deps.dataDir, "ticket-kinds.json");
  }

  enabled(projectId: Id): boolean {
    return SETTING ? this.deps.settings.resolve(SETTING, projectId).value : false;
  }

  /** Typ der Aufgabe (gesetzt oder vorgefunden), sonst `undefined` */
  async kindOf(taskId: Id): Promise<string | undefined> {
    const kind = (await this.load()).tasks[taskId]?.kind;
    return kind === undefined || kind === "" ? undefined : kind;
  }

  async entryOf(taskId: Id): Promise<TicketKindEntry | undefined> {
    return (await this.load()).tasks[taskId];
  }

  /**
   * Nach dem ersten gültigen Plan: Typ des Tickets setzen, wenn er fehlt. Wirft nie. Ein Plan ohne `kind` verbraucht den Versuch nicht
   * (der erste Plan mit `kind` gewinnt, auch bei Replan und Planvarianten).
   */
  async afterPlan(task: Task, plan: { kind?: string | undefined; kindReason?: string | undefined }): Promise<void> {
    try {
      await this.run(task, plan);
    } catch (error) {
      this.deps.log.warn("Ticket-Typ: Setzen fehlgeschlagen (Ablauf läuft weiter)", { taskId: task.id, message: errorText(error) });
    }
  }

  private async run(task: Task, plan: { kind?: string | undefined; kindReason?: string | undefined }): Promise<void> {
    if (task.source.kind !== "tracker" || task.source.externalId === undefined) return;
    const externalId = task.source.externalId;
    const known = (await this.load()).tasks[task.id];
    const project = await this.deps.projectOf(task.projectId);
    const pluginName = project?.trackerPlugin;
    const provider = pluginName ? this.deps.trackers.get(pluginName) : undefined;
    if (!project || !pluginName || !provider) return;
    const trackerProject = trackerProjectFromRepoUrl(project.repoUrl);
    const tracker = auditedTrackerExtensions(provider, { audit: this.deps.audit, projectId: project.id, actor: SYSTEM_AUDIT_ACTOR, pluginId: pluginName, cache: this.deps.cache });

    // Nur Lesen (unabhängig von der Einstellung): Ein von Menschen gesetzter Typ soll in Quine erscheinen. Höchstens einmal je Aufgabe vorab.
    let current: Awaited<ReturnType<typeof tracker.getIssueType>> | undefined;
    if (known?.checked !== true && known?.kind === undefined) {
      current = await tracker.getIssueType(trackerProject, externalId);
      const found = current.status === "ok" ? current.value : null;
      await this.mutate((s) => {
        s.tasks[task.id] = { attempted: false, ...s.tasks[task.id], checked: true, ...(found === null ? {} : { kind: found, source: "tracker" as const }) };
      });
      if (found !== null) return;
    }

    const wanted = sanitizeName(plan.kind);
    if (wanted === undefined) return;
    if (!this.enabled(task.projectId)) return;
    if (known?.attempted || known?.kind !== undefined) return;
    // Höchstens einmal je Aufgabe: Der Merker steht vor dem ersten Aufruf (lieber einmal zu wenig als zu oft).
    await this.mutate((s) => {
      s.tasks[task.id] = { ...s.tasks[task.id], attempted: true, at: this.deps.now().toISOString() };
    });
    current ??= await tracker.getIssueType(trackerProject, externalId);
    if (current.status === "unsupported") {
      this.deps.log.info("Ticket-Typ: Der Tracker bietet keine Issue Types an", { taskId: task.id, reason: current.reason });
      return;
    }
    if (current.value !== null) {
      await this.remember(task.id, { kind: current.value, source: "tracker" });
      return;
    }
    const listed = await tracker.listIssueTypes(trackerProject);
    if (listed.status === "unsupported") return;
    const match = listed.value.find((t) => t.name.toLowerCase() === wanted.toLowerCase());
    if (!match) {
      const note = `Kein passender Ticket-Typ für „${wanted}“ (vorhanden: ${listed.value.map((t) => t.name).join(", ") || "keine"}); nichts gesetzt`;
      await this.remember(task.id, { note });
      this.deps.log.info("Ticket-Typ: kein passender Typ, nichts gesetzt", { taskId: task.id, wanted, available: listed.value.map((t) => t.name) });
      return;
    }
    // Direkt vor dem Setzen noch einmal lesen: ein Mensch kann den Typ inzwischen gesetzt haben.
    const again = await tracker.getIssueType(trackerProject, externalId);
    if (again.status === "ok" && again.value !== null) {
      await this.remember(task.id, { kind: again.value, source: "tracker" });
      return;
    }
    if (again.status !== "ok") return;
    const set = await tracker.setIssueType(trackerProject, externalId, match.name);
    if (set.status === "unsupported") return;
    const reason = sanitizeLine(plan.kindReason ?? "", MAX_KIND_REASON);
    await this.remember(task.id, { kind: match.name, source: "quine", ...(reason === "" ? {} : { note: reason }) });
  }

  private async remember(taskId: Id, value: Pick<TicketKindEntry, "kind" | "source" | "note">): Promise<void> {
    await this.mutate((s) => {
      s.tasks[taskId] = { attempted: true, ...s.tasks[taskId], ...value };
    });
  }

  /** Wartet auf laufende Schreibvorgänge (beim Beenden des Servers). */
  async flush(): Promise<void> {
    await this.chain;
  }

  private load(): Promise<State> {
    if (this.state) return Promise.resolve(this.state);
    this.loading ??= readFile(this.file, "utf8")
      .then((text) => stateSchema.parse(JSON.parse(text)))
      .catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("ticket-kinds.json ist unlesbar und wird ignoriert; es gilt: keine Typen", { message: errorText(error) });
        return stateSchema.parse({});
      })
      .then((s) => (this.state ??= s));
    return this.loading;
  }

  private mutate(fn: (state: State) => void): Promise<void> {
    const run = this.chain.then(async () => {
      const next = structuredClone(await this.load());
      fn(next);
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      await rename(tmp, this.file);
      this.state = next;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}
