/**
 * Plan-Abgleich vor dem Push (`build.planCheck`): Der Agent schreibt `.quine/plan-check.json`, je Plan-Schritt und je Plan-Test ein Eintrag.
 * Der Worker prüft die Datei; Lücken bekommt der Agent einmal zur Nachbesserung, danach wird in jedem Fall gepusht. Die Datei ist Text eines
 * Agenten (Fremdtext): Der Worker liest sie nur über `ws.exec`, begrenzt ihre Größe und maskiert/kürzt jeden Text vor der Meldung.
 * Reine Funktionen, ohne Zugriff auf Dateien oder Git.
 */

export const PLAN_CHECK_FILE = "/workspace/.quine/plan-check.json";
/** Größer wird die Datei nicht gelesen (Zeichen) */
export const MAX_PLAN_CHECK_BYTES = 200_000;
/** Obergrenze der Punkte (Schritte plus Tests) und der Lücken, passend zum Schema des Servers */
export const MAX_PLAN_CHECK_ITEMS = 100;
export const MAX_PLAN_CHECK_REASON = 500;
export const MAX_PLAN_CHECK_WHERE = 20;
export const MAX_PLAN_CHECK_PATH = 300;
const MAX_ITEM_ID = 20;

/** Ein Punkt des freigegebenen Plans mit stabiler Kennung: Schritte `S1…Sn`, Tests `T1…Tm` */
export interface PlanCheckItem {
  id: string;
  kind: "step" | "test";
  text: string;
}

export interface PlanCheckEntry {
  item: string;
  status: "done" | "skipped";
  where?: string[];
  reason?: string;
}

/** Eine Lücke: Kennung des Punkts und Art; die Texte entstehen erst bei der Ausgabe (Deutsch für Menschen, Englisch für den Agenten) */
export interface PlanCheckGap {
  item: string;
  code: "missing" | "duplicate" | "unknown" | "no-reason" | "outside-diff" | "invalid" | "no-list";
  detail?: string;
}

export interface PlanCheckReport {
  items: PlanCheckEntry[];
  gaps: PlanCheckGap[];
}

/** Kennungen für Schritte und Tests des freigegebenen Plans; ohne Plan leer (dann gibt es nichts abzugleichen) */
export function planCheckItems(plan: { steps: readonly string[]; tests: readonly string[] } | undefined): PlanCheckItem[] {
  if (!plan) return [];
  const steps = plan.steps.map((text, i) => ({ id: `S${i + 1}`, kind: "step" as const, text }));
  const tests = plan.tests.map((text, i) => ({ id: `T${i + 1}`, kind: "test" as const, text }));
  return [...steps, ...tests].slice(0, MAX_PLAN_CHECK_ITEMS);
}

/** Pfad vereinheitlichen: Schrägstriche, kein führendes `./` oder `/`, keine doppelten Schrägstriche */
export function normalizePlanPath(path: string): string {
  return path
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/$/, "");
}

/** Liegt der genannte Pfad im Diff? Auch ein Ordner, der geänderte Dateien enthält, zählt. */
function inDiff(path: string, changed: ReadonlySet<string>): boolean {
  if (changed.has(path)) return true;
  const prefix = `${path}/`;
  for (const c of changed) if (c.startsWith(prefix)) return true;
  return false;
}

const clip = (text: string, max: number): string => text.replace(/\s+/g, " ").trim().slice(0, max);

/** Alle Punkte fehlen: Datei fehlt, ist zu groß oder kein gültiges JSON */
function noList(items: readonly PlanCheckItem[], detail: string): PlanCheckReport {
  return { items: [], gaps: items.map((i) => ({ item: i.id, code: "no-list" as const, detail })) };
}

/**
 * Prüft den Inhalt von `.quine/plan-check.json` gegen die Punkte des Plans. `text` ist `undefined`, wenn die Datei fehlt oder nicht lesbar war.
 * `changed` sind die Dateien des Diffs (bereits normalisiert); `undefined` = nicht ermittelbar, dann wird `where` nicht geprüft. `scrub` maskiert
 * Secrets in jedem Text, der weitergegeben wird. Wirft nie.
 */
export function parsePlanCheck(text: string | undefined, items: readonly PlanCheckItem[], changed: ReadonlySet<string> | undefined, scrub: (text: string) => string = (t) => t): PlanCheckReport {
  if (text === undefined) return noList(items, "file missing");
  if (text.length > MAX_PLAN_CHECK_BYTES) return noList(items, "file too large");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return noList(items, "not valid JSON");
  }
  const raw = Array.isArray(json) ? json : json !== null && typeof json === "object" && Array.isArray((json as { items?: unknown }).items) ? (json as { items: unknown[] }).items : undefined;
  if (raw === undefined) return noList(items, "no list of entries");
  const known = new Map(items.map((i) => [i.id, i]));
  const seen = new Set<string>();
  const gaps: PlanCheckGap[] = [];
  const out: PlanCheckEntry[] = [];
  for (const entry of raw.slice(0, MAX_PLAN_CHECK_ITEMS * 2)) {
    const e = entry !== null && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, unknown>) : undefined;
    const id = typeof e?.item === "string" ? normalizeId(e.item) : undefined;
    if (e === undefined || id === undefined) {
      gaps.push({ item: "?", code: "invalid", detail: "entry without item" });
      continue;
    }
    if (!known.has(id)) {
      gaps.push({ item: clip(scrub(id), MAX_ITEM_ID), code: "unknown" });
      continue;
    }
    if (seen.has(id)) {
      gaps.push({ item: id, code: "duplicate" });
      continue;
    }
    seen.add(id);
    if (e.status !== "done" && e.status !== "skipped") {
      gaps.push({ item: id, code: "invalid", detail: "status must be done or skipped" });
      continue;
    }
    const reason = typeof e.reason === "string" ? clip(scrub(e.reason), MAX_PLAN_CHECK_REASON) : "";
    const rawWhere = Array.isArray(e.where) ? e.where.filter((w): w is string => typeof w === "string") : [];
    const where = rawWhere.slice(0, MAX_PLAN_CHECK_WHERE).map((w) => normalizePlanPath(w)).filter((w) => w !== "");
    if (e.status === "skipped" && reason === "") gaps.push({ item: id, code: "no-reason" });
    const outside = changed === undefined ? [] : where.filter((w) => !inDiff(w, changed));
    if (outside.length > 0) gaps.push({ item: id, code: "outside-diff", detail: outside.slice(0, 3).map((w) => clip(scrub(w), MAX_PLAN_CHECK_PATH)).join(", ") });
    out.push({
      item: id,
      status: e.status,
      ...(where.length > 0 ? { where: where.map((w) => clip(scrub(w), MAX_PLAN_CHECK_PATH)) } : {}),
      ...(reason === "" ? {} : { reason }),
    });
  }
  for (const i of items) if (!seen.has(i.id)) gaps.push({ item: i.id, code: "missing" });
  return { items: out, gaps: gaps.slice(0, MAX_PLAN_CHECK_ITEMS) };
}

/** `s1`, ` S1 ` → `S1`; sonst unverändert (gekürzt) */
function normalizeId(raw: string): string {
  return raw.trim().toUpperCase().slice(0, MAX_ITEM_ID);
}

/** Lücke als Satz für Menschen (PR-Text, Live-Log) */
export function gapTextDe(g: PlanCheckGap, items: readonly PlanCheckItem[]): string {
  const text = items.find((i) => i.id === g.item)?.text;
  const what = text === undefined ? g.item : `${g.item} (${clip(text, 80)})`;
  switch (g.code) {
    case "missing": return `${what}: fehlt in der Liste`;
    case "duplicate": return `${what}: mehrfach in der Liste`;
    case "unknown": return `${g.item}: unbekannte Kennung`;
    case "no-reason": return `${what}: ausgelassen ohne Begründung`;
    case "outside-diff": return `${what}: genannte Datei nicht im Diff (${g.detail ?? ""})`;
    case "invalid": return `${what}: ungültiger Eintrag${g.detail ? ` (${g.detail})` : ""}`;
    case "no-list": return `${what}: keine gültige Liste (${g.detail ?? "unbekannt"})`;
  }
}

/** Lücke als englischer Satz für den Prompt des zweiten Durchgangs */
export function gapTextEn(g: PlanCheckGap): string {
  switch (g.code) {
    case "missing": return `${g.item}: no entry in the list`;
    case "duplicate": return `${g.item}: more than one entry`;
    case "unknown": return `${g.item}: unknown item id (use only the ids given)`;
    case "no-reason": return `${g.item}: skipped without a reason`;
    case "outside-diff": return `${g.item}: named file(s) not in the diff (${g.detail ?? ""})`;
    case "invalid": return `${g.item}: invalid entry${g.detail ? ` (${g.detail})` : ""}`;
    case "no-list": return `${g.item}: no valid list (${g.detail ?? "unknown"})`;
  }
}
