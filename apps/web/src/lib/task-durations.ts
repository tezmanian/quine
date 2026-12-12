import { planTimes } from "./task-timeline";
import type { HistoryEntry, Plan, Run, WaitReason } from "./types";

/**
 * Präfix der Setup-Meldungen des Workers (`SETUP_PREFIX` in `apps/worker/src/job.ts`). Ändert der Worker den Text,
 * verschwindet das Setup-Segment; der Test fixiert den Präfix.
 */
export const SETUP_PREFIX = "Vorbereitung:";

export type WaitKind = "worker" | "human" | "dependency" | "uptime";

export interface TimeSegment {
  kind: "work" | "setup" | "wait";
  /** nur bei `kind: "wait"` */
  reason?: WaitKind;
  from: string;
  to: string;
  ms: number;
  runId?: string;
  phase?: string;
}

export interface TimelineRow {
  /** fehlt bei der offenen Wartezeit nach dem letzten Lauf */
  runId?: string;
  phase?: string;
  agent?: string;
  status?: string;
  segments: TimeSegment[];
}

export interface StageTimeline {
  rows: TimelineRow[];
  from?: string;
  to?: string;
  spanMs: number;
  /** Summen ohne Doppelzählung paralleler Läufe; Priorität bei Überlappung: Arbeit > Setup > Mensch > sonstiges Warten */
  waitingForYouMs: number;
  agentWorkingMs: number;
  setupMs: number;
  otherWaitMs: number;
}

export interface TimelineInput {
  task: { createdAt: string; status: string; ignoredLog?: { at: string }[] | undefined; waitReason?: WaitReason | undefined };
  runs: readonly Pick<Run, "id" | "phase" | "agent" | "status" | "startedAt" | "finishedAt" | "pullRequest">[];
  plans?: readonly Plan[];
  /** Setup-Fenster je Lauf (aus `setupWindow`) */
  setups?: readonly { runId: string; from: string; to: string }[];
  /** „Jetzt“ für laufende Läufe und offene Wartezeit; ohne Angabe bleiben sie offen und zählen nicht */
  now?: string | undefined;
}

const ms = (iso: string | undefined): number | undefined => {
  if (iso === undefined) return undefined;
  const v = Date.parse(iso);
  return Number.isNaN(v) ? undefined : v;
};

/** Erstes bis letztes Setup-Ereignis („Vorbereitung: …“) eines Laufverlaufs; ohne solche Meldungen `undefined`. */
export function setupWindow(events: readonly HistoryEntry[]): { from: string; to: string } | undefined {
  const times = events
    .filter((e) => e.event.type === "message" && e.event.text.startsWith(SETUP_PREFIX))
    .map((e) => e.at)
    .filter((at) => ms(at) !== undefined)
    .sort((a, b) => (ms(a) as number) - (ms(b) as number));
  const first = times[0];
  const last = times.at(-1);
  return first !== undefined && last !== undefined ? { from: first, to: last } : undefined;
}

/** Wartegrund der aktuellen Aufgabe aus dem Code des Servers. */
function reasonOfCode(code: WaitReason["code"]): WaitKind {
  switch (code) {
    case "dependency-open":
    case "external-blocker":
      return "dependency";
    case "agent-limit":
      return "uptime";
    case "paused-project":
    case "paused-task":
    case "variants-review":
      return "human";
    default:
      return "worker";
  }
}

const HUMAN_STATUS: ReadonlySet<string> = new Set(["awaiting-approval", "approved", "in-review", "waiting-for-info"]);

const iso = (v: number): string => new Date(v).toISOString();

const PRIORITY = { work: 4, setup: 3, human: 2, other: 1 } as const;

/**
 * Zeitleiste einer Aufgabe: je Lauf eine Zeile mit Wartezeit davor, Setup und Arbeit.
 *
 * Der Server speichert keine Wartegründe im Verlauf; sie werden aus den Lücken abgeleitet:
 * - Lücke zwischen Planende und Freigabe/Ablehnung: Mensch.
 * - Lücke nach einem build-Lauf mit PR bis zum nächsten build-Lauf (Nachbesserung): Mensch.
 * - Lücke vor dem ersten Lauf bis zum Ende der letzten Ignorierung einer Abhängigkeit: Abhängigkeit.
 * - `limit-paused`-Lauf und die Lücke danach: Betriebszeit (Abo-Limit).
 * - Alles andere ist nicht sicher bestimmbar und fällt auf „Worker/Warteschlange“ (häufigster Fall).
 * - Offene Wartezeit der aktuellen Aufgabe: Status bzw. `waitReason.code`.
 */
export function buildStageTimeline(input: TimelineInput): StageTimeline {
  const now = ms(input.now);
  const created = ms(input.task.createdAt);
  const plans = input.plans ?? [];
  const setupOf = new Map((input.setups ?? []).map((s) => [s.runId, s]));
  const planEnd = planTimes(plans, input.runs as Run[]);
  const approvals = plans
    .map((p) => ({ end: ms(planEnd.get(p.id)), at: ms(p.approval?.at) }))
    .filter((a): a is { end: number | undefined; at: number } => a.at !== undefined);
  const depUntil = Math.max(0, ...(input.task.ignoredLog ?? []).map((l) => ms(l.at) ?? 0));

  const runs = input.runs
    .map((r) => {
      const start = ms(r.startedAt);
      if (start === undefined) return undefined;
      const fin = ms(r.finishedAt) ?? (r.status === "running" || r.status === "queued" ? now : undefined) ?? start;
      return { run: r, start, end: Math.max(start, fin) };
    })
    .filter((r): r is NonNullable<typeof r> => r !== undefined)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const rows: TimelineRow[] = [];
  const wait = (segs: TimeSegment[], reason: WaitKind, a: number, b: number, run?: { id: string; phase: string }): void => {
    if (b <= a) return;
    segs.push({ kind: "wait", reason, from: iso(a), to: iso(b), ms: b - a, ...(run ? { runId: run.id, phase: run.phase } : {}) });
  };

  let cursor = created;
  let prev: (typeof runs)[number] | undefined;
  for (const r of runs) {
    const segs: TimeSegment[] = [];
    const id = { id: r.run.id, phase: r.run.phase };
    if (cursor !== undefined && r.start > cursor) {
      // Lücke in Abschnitte teilen: bis zur ersten Freigabe in der Lücke wartet der Mensch
      const inGap = approvals.filter((a) => a.at > cursor! && a.at <= r.start).sort((a, b) => a.at - b.at);
      let at = cursor;
      if (inGap.length > 0) {
        const last = inGap[inGap.length - 1]!.at;
        wait(segs, "human", at, last, id);
        at = last;
      } else if (prev === undefined && depUntil > cursor) {
        const until = Math.min(depUntil, r.start);
        wait(segs, "dependency", at, until, id);
        at = until;
      } else if (prev?.run.status === "limit-paused") {
        wait(segs, "uptime", at, r.start, id);
        at = r.start;
      } else if (prev?.run.phase === "build" && prev.run.pullRequest !== undefined && r.run.phase === "build") {
        wait(segs, "human", at, r.start, id);
        at = r.start;
      }
      wait(segs, "worker", at, r.start, id);
    }
    if (r.run.status === "limit-paused") {
      if (r.end > r.start) segs.push({ kind: "wait", reason: "uptime", from: iso(r.start), to: iso(r.end), ms: r.end - r.start, runId: r.run.id, phase: r.run.phase });
    } else {
      const s = setupOf.get(r.run.id);
      const sEnd = s !== undefined ? Math.min(Math.max(ms(s.to) ?? r.start, r.start), r.end) : r.start;
      if (sEnd > r.start) segs.push({ kind: "setup", from: iso(r.start), to: iso(sEnd), ms: sEnd - r.start, runId: r.run.id, phase: r.run.phase });
      if (r.end > sEnd) segs.push({ kind: "work", from: iso(sEnd), to: iso(r.end), ms: r.end - sEnd, runId: r.run.id, phase: r.run.phase });
    }
    rows.push({ runId: r.run.id, phase: r.run.phase, agent: r.run.agent, status: r.run.status, segments: segs });
    cursor = Math.max(cursor ?? r.end, r.end);
    prev = r;
  }

  // Offene Wartezeit nach dem letzten Lauf (nur bei nicht beendeter Aufgabe)
  const open = !["done", "failed", "cancelled", "rejected"].includes(input.task.status) && !runs.some((r) => r.run.status === "running" || r.run.status === "queued");
  if (open && now !== undefined && cursor !== undefined && now > cursor && runs.length > 0) {
    const reason = HUMAN_STATUS.has(input.task.status) ? "human" : input.task.waitReason ? reasonOfCode(input.task.waitReason.code) : "worker";
    const segs: TimeSegment[] = [];
    wait(segs, reason, cursor, now);
    rows.push({ segments: segs });
  }

  // Summen: elementare Intervalle zwischen allen Grenzen, die stärkste Kategorie gewinnt
  const all = rows.flatMap((r) => r.segments);
  const points = [...new Set(all.flatMap((s) => [Date.parse(s.from), Date.parse(s.to)]))].sort((a, b) => a - b);
  const sums = { work: 0, setup: 0, human: 0, other: 0 };
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    let best = 0;
    let key: keyof typeof sums | undefined;
    for (const s of all) {
      if (Date.parse(s.from) > a || Date.parse(s.to) < b) continue;
      const k: keyof typeof sums = s.kind === "work" ? "work" : s.kind === "setup" ? "setup" : s.reason === "human" ? "human" : "other";
      if (PRIORITY[k] > best) {
        best = PRIORITY[k];
        key = k;
      }
    }
    if (key) sums[key] += b - a;
  }
  const from = points[0];
  const to = points.at(-1);
  return {
    rows,
    ...(from !== undefined ? { from: iso(from) } : {}),
    ...(to !== undefined ? { to: iso(to) } : {}),
    spanMs: from !== undefined && to !== undefined ? to - from : 0,
    waitingForYouMs: sums.human,
    agentWorkingMs: sums.work,
    setupMs: sums.setup,
    otherWaitMs: sums.other,
  };
}
