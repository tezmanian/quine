import type { AgentEvent } from "@quine/plugin-sdk";
import { parseChecksLine } from "./checks-log";
import { normalizePath } from "./file-changes";
import type { LogLine } from "./merge-history";

/**
 * Sitzungsansicht des Agent-Logs: leitet aus den flachen `AgentEvent`s eine Folge von Schritten ab (Befehl, Datei gelesen,
 * Änderung als Diff, Skill, MCP, Subagent …). Reine Logik, keine Annahmen über das, was der Agent nicht gemeldet hat:
 * Das SDK-Ereignis kennt heute weder Ausgabe noch Exit-Code noch Zuordnung zu Subagents (Vorschlag in `inbox/`). Trägt ein
 * `tool_call` künftig die optionalen Felder `id`, `parentId`, `output`, `exitCode`, `durationMs`, werden sie gezeigt; fehlen sie,
 * bleibt das Feld leer (die Oberfläche schreibt „nicht verfügbar“), es wird nichts geraten.
 */

export type StepKind = "message" | "command" | "read" | "edit" | "file" | "skill" | "mcp" | "subagent" | "tool" | "approval" | "usage" | "done";

export interface DiffLine {
  sign: "+" | "-";
  text: string;
}

export interface Step {
  /** Stabil über Live-Updates (Lauf und `seq`, sonst Lauf und Position), damit Aufgeklapptes aufgeklappt bleibt */
  key: string;
  runId: string;
  kind: StepKind;
  at: string;
  /** Näherung: bis zum nächsten Ereignis desselben Laufs (parallele Aufrufe, Subagents verfälschen sie); `durationMs` des Ereignisses hat Vorrang */
  durationMs?: number | undefined;
  /** Tiefe der Einrückung (0 = oberste Ebene) */
  depth: number;
  /** Werkzeugname oder Typ des Ereignisses */
  name: string;
  /** Kurztext für die zugeklappte Zeile */
  summary: string;
  command?: string | undefined;
  path?: string | undefined;
  diff?: DiffLine[] | undefined;
  /** Wurde der Diff gekürzt? */
  diffTruncated?: boolean | undefined;
  skill?: string | undefined;
  mcp?: { server: string; tool: string } | undefined;
  /** Nur wenn das Ereignis sie trägt */
  output?: string | undefined;
  exitCode?: number | undefined;
  /** Fehler: `done` mit ok=false, abgelehntes Werkzeug, Limit, rote Prüfung, Exit-Code ≠ 0 */
  error: boolean;
  children: Step[];
}

const MAX_COMMAND = 2000;
const MAX_DIFF_LINES = 200;
const MAX_DIFF_LINE = 500;

const READ_TOOLS = new Set(["Read", "Glob", "Grep", "NotebookRead", "LS"]);
const EDIT_TOOLS = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);
const MCP = /^mcp__([^_](?:[^_]|_(?!_))*)__(.+)$/;

const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}…` : s);

/** Name `mcp__<server>__<tool>` zerlegen; `undefined` bei anderen Namen. */
export function parseMcpName(name: string): { server: string; tool: string } | undefined {
  const m = MCP.exec(name);
  return m ? { server: m[1] as string, tool: m[2] as string } : undefined;
}

function splitLines(text: string): string[] {
  return text === "" ? [] : text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
}

/** Diff aus dem Input von Edit/Write/MultiEdit/NotebookEdit. Gekürzt auf wenige Zeilen, damit die Anzeige nicht mehr zeigt als das Log. */
export function diffFromInput(name: string, input: unknown): { diff: DiffLine[]; truncated: boolean } | undefined {
  const o = obj(input);
  const pairs: Array<[string, string]> = [];
  if (name === "Write") pairs.push(["", str(o["content"]) ?? ""]);
  else if (name === "NotebookEdit") pairs.push(["", str(o["new_source"]) ?? ""]);
  else if (name === "MultiEdit" && Array.isArray(o["edits"])) {
    for (const e of o["edits"]) pairs.push([str(obj(e)["old_string"]) ?? "", str(obj(e)["new_string"]) ?? ""]);
  } else if (name === "Edit") pairs.push([str(o["old_string"]) ?? "", str(o["new_string"]) ?? ""]);
  else return undefined;
  const all: DiffLine[] = pairs.flatMap(([a, b]) => [...splitLines(a).map((text) => ({ sign: "-" as const, text })), ...splitLines(b).map((text) => ({ sign: "+" as const, text }))]);
  if (all.length === 0) return undefined;
  return { diff: all.slice(0, MAX_DIFF_LINES).map((l) => ({ sign: l.sign, text: clip(l.text, MAX_DIFF_LINE) })), truncated: all.length > MAX_DIFF_LINES };
}

function briefOf(o: Record<string, unknown>): string {
  for (const k of ["file_path", "path", "notebook_path", "command", "pattern", "description"]) {
    const v = str(o[k]);
    if (v !== undefined) return clip(v, 160);
  }
  return "";
}

type Draft = Omit<Step, "depth" | "children" | "durationMs" | "key" | "runId" | "at">;

function draftOf(event: AgentEvent): Draft & { id?: string | undefined; parentId?: string | undefined; durationMs?: number | undefined } {
  switch (event.type) {
    case "message": {
      const check = parseChecksLine(event);
      return { kind: "message", name: "message", summary: event.text, error: check?.state === "red" };
    }
    case "tool_call": {
      const o = obj(event.input);
      const extra = obj(event); // optionale, additive Felder (siehe Kopf)
      const common = {
        id: str(extra["id"]),
        parentId: str(extra["parentId"]),
        durationMs: num(extra["durationMs"]),
        output: str(extra["output"]),
        exitCode: num(extra["exitCode"]),
      };
      const failed = common.exitCode !== undefined && common.exitCode !== 0;
      const base = { name: event.name, summary: briefOf(o) || event.name, error: failed, ...common };
      const mcp = parseMcpName(event.name);
      if (mcp) return { ...base, kind: "mcp", mcp, summary: `${mcp.server} · ${mcp.tool}` };
      if (event.name === "Bash") {
        const command = str(o["command"]);
        return { ...base, kind: "command", command: command === undefined ? undefined : clip(command, MAX_COMMAND), summary: clip(command ?? "", 160) || event.name };
      }
      if (event.name === "Skill") {
        const skill = str(o["skill"]) ?? str(o["name"]);
        return { ...base, kind: "skill", skill, summary: skill ?? event.name };
      }
      if (SUBAGENT_TOOLS.has(event.name)) return { ...base, kind: "subagent", summary: str(o["description"]) ?? str(o["subagent_type"]) ?? event.name };
      if (EDIT_TOOLS.has(event.name)) {
        const d = diffFromInput(event.name, event.input);
        const path = str(o["file_path"]) ?? str(o["notebook_path"]) ?? str(o["path"]);
        return { ...base, kind: "edit", path: path === undefined ? undefined : normalizePath(path), diff: d?.diff, diffTruncated: d?.truncated };
      }
      if (READ_TOOLS.has(event.name)) {
        const path = str(o["file_path"]) ?? str(o["path"]) ?? str(o["notebook_path"]);
        return { ...base, kind: "read", path: path === undefined ? undefined : normalizePath(path) };
      }
      return { ...base, kind: "tool" };
    }
    case "approval_request":
      return { kind: "approval", name: "approval", summary: event.action, error: true };
    case "file_change":
      return { kind: "file", name: "file_change", summary: event.path, path: event.path, error: false };
    case "usage":
      return { kind: "usage", name: "usage", summary: event.tokens === undefined ? "" : String(event.tokens), error: event.limitHit === true };
    case "done":
      return { kind: "done", name: "done", summary: event.summary, error: !event.ok };
  }
}

/**
 * Schritte der Sitzung aus den (nach Zeit sortierten) Zeilen. Subagents bekommen nur dann Kinder, wenn die Ereignisse eine
 * `parentId` tragen, die auf die `id` des Subagent-Aufrufs zeigt; ohne Zuordnung bleibt alles auf einer Ebene.
 */
export function buildSession(lines: readonly LogLine[]): Step[] {
  const positions = new Map<string, number>();
  const nextAt = new Map<number, string>();
  const lastByRun = new Map<string, number>();
  lines.forEach((l, i) => {
    const prev = lastByRun.get(l.runId);
    if (prev !== undefined) nextAt.set(prev, l.at);
    lastByRun.set(l.runId, i);
  });

  const steps: Step[] = [];
  const byId = new Map<string, Step>();
  const parentOf = new Map<Step, string>();
  lines.forEach((l, i) => {
    const pos = (positions.get(l.runId) ?? 0) + 1;
    positions.set(l.runId, pos);
    const { id, parentId, durationMs, ...draft } = draftOf(l.event);
    const next = nextAt.get(i);
    const approx = next === undefined ? undefined : new Date(next).getTime() - new Date(l.at).getTime();
    const step: Step = {
      ...draft,
      key: l.seq === undefined ? `${l.runId}@${pos}` : `${l.runId}#${l.seq}`,
      runId: l.runId,
      at: l.at,
      durationMs: durationMs ?? (approx !== undefined && Number.isFinite(approx) && approx >= 0 ? approx : undefined),
      depth: 0,
      children: [],
    };
    if (id !== undefined) byId.set(`${l.runId}:${id}`, step);
    if (parentId !== undefined) parentOf.set(step, `${l.runId}:${parentId}`);
    steps.push(step);
  });

  const roots: Step[] = [];
  for (const step of steps) {
    const parent = parentOf.has(step) ? byId.get(parentOf.get(step) as string) : undefined;
    if (parent && parent !== step) parent.children.push(step);
    else roots.push(step);
  }
  const setDepth = (list: Step[], depth: number, seen = new Set<Step>()): void => {
    for (const s of list) {
      if (seen.has(s)) continue;
      seen.add(s);
      s.depth = depth;
      setDepth(s.children, depth + 1, seen);
    }
  };
  setDepth(roots, 0);
  return roots;
}

/** Schritte in Anzeigereihenfolge (Eltern vor Kindern). */
export function flattenSteps(steps: readonly Step[]): Step[] {
  return steps.flatMap((s) => [s, ...flattenSteps(s.children)]);
}

/** Erster Fehler (Reihenfolge der Anzeige); `undefined`, wenn es keinen gibt. */
export function firstError(steps: readonly Step[]): Step | undefined {
  return flattenSteps(steps).find((s) => s.error);
}

function haystack(s: Step): string {
  return [s.name, s.summary, s.command, s.path, s.skill, s.mcp?.server, s.mcp?.tool, s.output, s.diff?.map((d) => d.text).join("\n")].filter((v): v is string => v !== undefined && v !== "").join("\n").toLowerCase();
}

/** Trifft der Schritt die Suche (ohne Beachtung der Groß-/Kleinschreibung)? Leere Suche trifft nichts. */
export function matchesQuery(step: Step, query: string): boolean {
  const q = query.trim().toLowerCase();
  return q !== "" && haystack(step).includes(q);
}

export type StepFilter = "all" | "commands" | "changes";

/** „Nur Befehle“: Bash. „Nur Änderungen“: Edit/Write und `file_change`. */
export function matchesFilter(step: Step, filter: StepFilter): boolean {
  if (filter === "all") return true;
  if (filter === "commands") return step.kind === "command";
  return step.kind === "edit" || step.kind === "file";
}

/**
 * Filtert den Baum: ein Schritt bleibt, wenn er selbst den Filter trifft oder ein Nachfahre (Eltern von Subagents bleiben
 * erhalten, damit die Einrückung stimmt). Kinder, die den Filter nicht treffen, entfallen. Gibt Kopien zurück.
 */
export function filterSteps(steps: readonly Step[], filter: StepFilter): Step[] {
  if (filter === "all") return steps.slice();
  return steps.flatMap((s) => {
    const children = filterSteps(s.children, filter);
    return matchesFilter(s, filter) || children.length > 0 ? [{ ...s, children }] : [];
  });
}

/** Schritte (in Anzeigereihenfolge), die die Suche treffen; `count` ist der Trefferzähler. */
export function searchSteps(steps: readonly Step[], query: string): { keys: string[]; count: number } {
  const keys = flattenSteps(steps).filter((s) => matchesQuery(s, query)).map((s) => s.key);
  return { keys, count: keys.length };
}

/** Dauer für die Anzeige: `1,2 s`, `3 min 4 s`; unter einer Sekunde `<1 s`. */
export function formatDuration(ms: number | undefined, locale = "de"): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return "<1 s";
  const total = Math.round(ms / 100) / 10;
  if (total < 60) return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(total)} s`;
  const s = Math.round(total);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h} h ${m} min` : `${m} min ${s % 60} s`;
}
