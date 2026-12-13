import type { Id, Logger, Project, Task, TaskStatus } from "@quine/plugin-sdk";
import { SYSTEM_AUDIT_ACTOR, type AuditInput } from "./audit-log.js";
import { trackerProjectFromRepoUrl } from "./intake.js";
import { CAPABILITY_TTL_MS, auditedTrackerExtensions, type CapabilityCache, type NamedItem } from "./tracker-extensions.js";

/**
 * Gleicht den nativen Status des Tickets (bei GitHub: Todo, In progress, In review, Done) mit dem Stand der Aufgabe ab.
 * Nur bei Zustandswechseln, nur vorwärts, nie gegen einen Menschen (Done, Not planned, Duplicate bleiben stehen). Abgelehnt, fehlgeschlagen
 * und abgebrochen ändern den Status nicht und schließen das Ticket nie. Die Schnittstelle ist `getNativeStatus`/`setNativeStatus`
 * (siehe `tracker-extensions.ts`); GitLab, Gitea und Jira können sie später genauso anbieten.
 */

/** Ziel je Quine-Status: Name und Kategorie des Zielstatus; `undefined` = Status im Ticket nicht anfassen */
export interface NativeTarget {
  name: string;
  category: string;
  rank: number;
}

const TODO: NativeTarget = { name: "Todo", category: "todo", rank: 1 };
const IN_PROGRESS: NativeTarget = { name: "In progress", category: "in_progress", rank: 2 };
const IN_REVIEW: NativeTarget = { name: "In review", category: "in_review", rank: 3 };
const DONE: NativeTarget = { name: "Done", category: "done", rank: 4 };

/** Reine Zuordnung Quine-Status ⇒ nativer Status. `rejected`, `failed` und `cancelled` bleiben ohne Ziel (Entscheidung des Menschen). */
export function nativeTargetFor(status: TaskStatus): NativeTarget | undefined {
  switch (status) {
    case "new":
    case "triage":
    case "waiting-for-info":
    case "planning":
    case "awaiting-approval":
      return TODO;
    case "approved":
    case "queued":
    case "running":
      return IN_PROGRESS;
    case "in-review":
      return IN_REVIEW;
    case "done":
      return DONE;
    default:
      return undefined;
  }
}

const norm = (s: string | undefined): string => (s ?? "").toLowerCase().replace(/[\s_-]+/g, " ").trim();
const TERMINAL = new Set(["done", "closed", "completed", "not planned", "duplicate", "canceled", "cancelled", "wontfix"]);

/** Rang eines Tickets-Status (Kategorie vor Name); `terminal`: Endstatus, `undefined`: unbekannter eigener Status */
export function rankOf(item: NamedItem): { rank: number; terminal: boolean } | undefined {
  for (const key of [norm(item.category), norm(item.name)]) {
    if (key === "") continue;
    if (TERMINAL.has(key)) return { rank: 4, terminal: true };
    if (key === "backlog") return { rank: 0, terminal: false };
    if (key === "todo" || key === "to do") return { rank: 1, terminal: false };
    if (key === "in progress") return { rank: 2, terminal: false };
    if (key === "in review") return { rank: 3, terminal: false };
  }
  return undefined;
}

/** Übergänge, die Quine selbst zurücksetzt (CI-/Konfliktreparatur, Änderungswunsch): In review darf dann zurück auf In progress. */
const REPAIR_FROM = "in-review";
const REPAIR_TO = new Set<TaskStatus>(["queued", "running", "approved"]);

export interface TicketStatusSyncDeps {
  getTask: (id: Id) => Promise<Task | undefined>;
  getProject: (id: Id) => Promise<Project | undefined>;
  /** `tickets.syncStatus` des Projekts */
  enabled: (projectId: Id) => boolean;
  trackers: { get(name: string): unknown };
  audit: { record(input: AuditInput): Promise<void> };
  cache: CapabilityCache;
  /** Gibt es zum Ticket eine jüngere Aufgabe? Dann gehört der Status ihr. */
  isSuperseded: (task: Task) => Promise<boolean>;
  log: Logger;
  now?: () => number;
}

export type SyncResult = "set" | "unchanged" | "skipped" | "off";

export class TicketStatusSync {
  private readonly last = new Map<Id, TaskStatus>();
  /** Repos ohne Status: bis zum Ablauf des Zwischenspeichers aus, einmal geloggt */
  private readonly disabled = new Map<string, number>();
  private readonly lists = new Map<string, { expires: number; items: NamedItem[] }>();

  constructor(private readonly deps: TicketStatusSyncDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * Nach dem Abgleich der Rückmeldung (Label, Kommentare) eines Statuswechsels aufrufen. Wirft bei echten Fehlern des Trackers;
   * der Aufrufer meldet sie gedrosselt und blockiert damit nichts.
   */
  async handle(taskId: Id, status: TaskStatus): Promise<SyncResult> {
    const previous = this.last.get(taskId);
    this.last.set(taskId, status);
    if (this.last.size > 5000) this.last.delete(this.last.keys().next().value as Id);
    const target = nativeTargetFor(status);
    if (target === undefined) return "skipped";
    const task = await this.deps.getTask(taskId);
    if (!task || task.source.kind !== "tracker" || task.source.externalId === undefined) return "skipped";
    if (!this.deps.enabled(task.projectId)) return "off";
    const project = await this.deps.getProject(task.projectId);
    if (!project?.trackerPlugin) return "skipped";
    const plugin = project.trackerPlugin;
    const repo = trackerProjectFromRepoUrl(project.repoUrl);
    const key = `${plugin}\u0000${repo}`;
    if ((this.disabled.get(key) ?? 0) > this.now()) return "off";
    if (await this.deps.isSuperseded(task)) return "skipped";
    const provider = this.deps.trackers.get(plugin);
    if (provider === undefined) return "skipped";
    const tracker = auditedTrackerExtensions(provider, { audit: this.deps.audit, projectId: project.id, actor: SYSTEM_AUDIT_ACTOR, pluginId: plugin, cache: this.deps.cache });
    const externalId = task.source.externalId;

    const current = await tracker.getNativeStatus(repo, externalId);
    if (current.status === "unsupported") return this.disable(key, project, current.reason);
    if (current.value !== undefined) {
      const have = rankOf(current.value);
      if (have === undefined || have.terminal) return "unchanged"; // Mensch ist weiter (Done, Not planned, Duplicate) oder eigener Status
      if (have.rank === target.rank) return "unchanged"; // schon auf dem Ziel, auch durch GitHubs Automatik
      if (have.rank > target.rank && !(previous === REPAIR_FROM && REPAIR_TO.has(status) && have.rank === IN_REVIEW.rank && target.rank === IN_PROGRESS.rank)) return "unchanged";
    }

    const list = await this.statuses(tracker, key, repo);
    if (list === "unsupported") return this.disable(key, project, "Statusliste nicht verfügbar");
    const wanted = list.find((i) => norm(i.name) === norm(target.name)) ?? list.find((i) => norm(i.category) === norm(target.category));
    if (wanted === undefined) {
      this.deps.log.debug("Zielstatus fehlt im Repo, Status im Ticket nicht gesetzt", { projectId: project.id, target: target.name });
      return "unchanged";
    }
    const set = await tracker.setNativeStatus(repo, externalId, wanted.name);
    if (set.status === "unsupported") return this.disable(key, project, set.reason);
    return "set";
  }

  private async statuses(tracker: ReturnType<typeof auditedTrackerExtensions>, key: string, repo: string): Promise<NamedItem[] | "unsupported"> {
    const hit = this.lists.get(key);
    if (hit !== undefined && hit.expires > this.now()) return hit.items;
    const res = await tracker.listNativeStatuses(repo);
    if (res.status === "unsupported") return "unsupported";
    this.lists.set(key, { expires: this.now() + CAPABILITY_TTL_MS, items: res.value });
    return res.value;
  }

  private disable(key: string, project: Project, reason: string): SyncResult {
    if ((this.disabled.get(key) ?? 0) <= this.now()) {
      this.deps.log.info("Ticket-Status wird für dieses Repo nicht abgeglichen: Funktion nicht vorhanden", { projectId: project.id, reason });
    }
    this.disabled.set(key, this.now() + CAPABILITY_TTL_MS);
    return "off";
  }
}
