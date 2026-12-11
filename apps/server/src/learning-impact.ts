import { z } from "zod";
import type { LearningEvent } from "./learning-events.js";

/**
 * Wirkung der Regeln messen (Entscheidung 0033, Baustein B). Alles hier ist rein (keine Datei, keine Uhr, kein Aufruf).
 *
 * Der Server kennt die freigegebenen Regeln nur über die Meldung `active` des Workers (Standard-Branch). Je Regel zählt er Ereignisse
 * „derselben Art“:
 *  - davor  = Belege der Regel plus zugeordnete Ereignisse mit Zeit < `since`
 *  - danach = zugeordnete Ereignisse mit Zeit ≥ `since`
 * Zugeordnet wird nur über die Belege und die Einordnung (`matches`) des Lernlaufs; Kennungen unbekannter Ereignisse oder Regeln werden
 * verworfen. Ein Ereignis zählt je Regel höchstens einmal (`counted`). Die Zähler stehen im Zustand und werden nie neu berechnet, damit
 * sie erhalten bleiben, wenn alte Ereignisse (Grenze 500 je Projekt) wegfallen.
 */

/** Eine Regel ohne zugeordneten Treffer seit „seit“ wird nach so vielen Tagen zum Entfernen vorgeschlagen */
export const REMOVE_AFTER_DAYS = 90;
/** Höchstzahl der Regeln im Zustand je Projekt */
export const MAX_ACTIVE_RULES = 200;
/** Höchstzahl der gemerkten, schon gezählten Ereignis-Kennungen je Regel */
export const MAX_COUNTED = 1000;

const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Meldung des Workers: eine aktive Regel aus `.quine/learnings.md` des Standard-Branches */
export const activeRuleSchema = z
  .object({
    id: z.string().min(1).max(64),
    since: z.string().max(10),
    evidence: z.array(z.string().max(20)).max(30).default([]),
    roles: z.array(z.string().max(20)).max(10).default([]),
  })
  .strict();
export type ActiveRule = z.infer<typeof activeRuleSchema>;

/** Einordnung des Lernlaufs: Ereignis (Kennung) gehört zur Art der Regel (Kennung) */
export const matchSchema = z.object({ event: z.string().max(20), rule: z.string().max(64) }).strict();
export type RuleMatch = z.infer<typeof matchSchema>;

/** Vorschlag des Agents, eine Regel zu entfernen (nur ein Zusatz, der Server entscheidet selbst) */
export const removeInputSchema = z.object({ id: z.string().min(1).max(64), reason: z.string().max(300).default("") }).strict();
export type RemoveInput = z.infer<typeof removeInputSchema>;

/** Zustand einer aktiven Regel (in `learning.json`) */
export const ruleStateSchema = z.object({
  id: z.string(),
  since: z.string(),
  evidence: z.array(z.string()).default([]),
  roles: z.array(z.string()).default([]),
  firstSeenAt: z.string(),
  /** Zeitpunkt der letzten Messung (Lernlauf, der die Regel als aktiv gemeldet hat) */
  lastCheckedAt: z.string().optional(),
  hits: z
    .object({
      before: z.number().int().min(0).default(0),
      after: z.number().int().min(0).default(0),
      /** Zeit des jüngsten Treffers nach „seit“ */
      lastAt: z.string().optional(),
    })
    .default({}),
  /** Ereignisse, die schon gezählt sind (Belege und Zuordnungen); verhindert Doppelzählung */
  counted: z.array(z.string()).default([]),
  /** Wann zuletzt vorgeschlagen wurde, die Regel zu entfernen */
  removeProposedAt: z.string().optional(),
});
export type RuleState = z.infer<typeof ruleStateSchema>;

export interface DroppedMatch {
  event: string;
  rule: string;
  reason: string;
}

/** Beginn des Tages `since` (UTC) in ms oder `NaN` */
export function sinceMs(since: string): number {
  return DATE_RE.test(since) ? Date.parse(`${since}T00:00:00.000Z`) : Number.NaN;
}

/** Alter der Regel in vollen Tagen (negativ ausgeschlossen); `undefined` bei ungültigem Datum */
export function ruleAgeDays(since: string, now: Date): number | undefined {
  const start = sinceMs(since);
  return Number.isNaN(start) ? undefined : Math.max(0, Math.floor((now.getTime() - start) / DAY_MS));
}

/**
 * Zustand der Regeln an die gemeldeten aktiven Regeln angleichen: Neue Regeln starten mit ihren Belegen als „davor“, bekannte behalten ihre
 * Zähler (bei geändertem „seit“ beginnt die Zählung neu), nicht mehr gemeldete entfallen. Regeln mit ungültigem Datum werden übergangen.
 */
export function syncRules(current: readonly RuleState[], active: readonly ActiveRule[], now: Date): { rules: RuleState[]; skipped: string[] } {
  const byId = new Map(current.map((r) => [r.id, r]));
  const rules: RuleState[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  for (const a of active.slice(0, MAX_ACTIVE_RULES)) {
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    if (Number.isNaN(sinceMs(a.since))) {
      skipped.push(a.id);
      continue;
    }
    const evidence = [...new Set(a.evidence)];
    const old = byId.get(a.id);
    if (old && old.since === a.since) {
      const fresh = evidence.filter((e) => !old.counted.includes(e));
      rules.push({ ...old, evidence, roles: [...a.roles], hits: { ...old.hits, before: old.hits.before + fresh.length }, counted: [...old.counted, ...fresh].slice(-MAX_COUNTED) });
    } else {
      rules.push(ruleStateSchema.parse({ id: a.id, since: a.since, evidence, roles: a.roles, firstSeenAt: now.toISOString(), hits: { before: evidence.length, after: 0 }, counted: evidence.slice(0, MAX_COUNTED) }));
    }
  }
  return { rules, skipped };
}

/**
 * Treffer zählen. `events` sind die Ereignisse, über die der Lauf urteilen durfte. Nur Zuordnungen auf echte Ereignisse und bekannte Regeln
 * zählen; der Rest wird zurückgegeben (zum Protokollieren). Gezählte Ereignisse zählen nie ein zweites Mal. Setzt `lastCheckedAt`.
 */
export function measureImpact(input: { rules: readonly RuleState[]; events: readonly Pick<LearningEvent, "id" | "at">[]; matches: readonly RuleMatch[]; now: Date }): { rules: RuleState[]; dropped: DroppedMatch[]; counted: number } {
  const events = new Map(input.events.map((e) => [e.id, e]));
  const rules = input.rules.map((r) => structuredClone(r));
  const byId = new Map(rules.map((r) => [r.id, r]));
  const dropped: DroppedMatch[] = [];
  let counted = 0;
  for (const m of input.matches) {
    const rule = byId.get(m.rule);
    const event = events.get(m.event);
    if (!rule) {
      dropped.push({ ...m, reason: "Regel unbekannt oder nicht aktiv" });
      continue;
    }
    if (!event) {
      dropped.push({ ...m, reason: "Ereignis unbekannt" });
      continue;
    }
    if (rule.counted.includes(event.id)) continue;
    const at = Date.parse(event.at);
    const start = sinceMs(rule.since);
    if (Number.isNaN(at) || Number.isNaN(start)) {
      dropped.push({ ...m, reason: "Zeit nicht lesbar" });
      continue;
    }
    rule.counted = [...rule.counted, event.id].slice(-MAX_COUNTED);
    counted += 1;
    if (at < start) rule.hits.before += 1;
    else {
      rule.hits.after += 1;
      if (rule.hits.lastAt === undefined || Date.parse(rule.hits.lastAt) < at) rule.hits.lastAt = new Date(at).toISOString();
    }
  }
  const stamp = input.now.toISOString();
  for (const r of rules) r.lastCheckedAt = stamp;
  return { rules, dropped, counted };
}

/**
 * Regeln, die zum Entfernen vorzuschlagen sind: mindestens `REMOVE_AFTER_DAYS` Tage seit „seit“, gemessen (mindestens eine Messung nach
 * der Aufnahme), kein zugeordneter Treffer danach und nicht innerhalb der Frist schon vorgeschlagen.
 */
export function removalCandidates(rules: readonly RuleState[], now: Date): RuleState[] {
  return rules.filter((r) => {
    const age = ruleAgeDays(r.since, now);
    if (age === undefined || age < REMOVE_AFTER_DAYS || r.hits.after > 0 || r.lastCheckedAt === undefined) return false;
    if (r.removeProposedAt !== undefined) {
      const proposed = Date.parse(r.removeProposedAt);
      if (!Number.isNaN(proposed) && now.getTime() - proposed < REMOVE_AFTER_DAYS * DAY_MS) return false;
    }
    return true;
  });
}
