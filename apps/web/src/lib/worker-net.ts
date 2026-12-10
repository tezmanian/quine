import type { I18nCtx } from "@/i18n/ctx";
import type { TFunction } from "@/i18n/translate";
import type { SandboxNetReason, WorkerSettingsReport } from "./types";

/** Gründe, die der Server annimmt (`NET_REASONS` in `apps/server/src/settings.ts`); alles andere zeigt die UI als „Fehler“. */
const KNOWN: readonly SandboxNetReason[] = ["not-allowed", "not-public", "dns", "timeout", "port", "error", "not-checked"];

/** Text zu einem Grund, z. B. „Adresse nicht öffentlich“. Unbekannte Werte werden nie ausgegeben, sondern zu „Fehler“. */
export function netReasonText(t: TFunction, reason: string | undefined): string {
  return t(`net.reason.${KNOWN.includes(reason as SandboxNetReason) ? reason : "error"}`);
}

export interface NetWarnings {
  /** Warnungen, je eine Zeile: „Sandbox: registry.npmjs.org nicht erreichbar (Adresse nicht öffentlich)“ */
  lines: string[];
  /** Hinweis, wenn `registry.npmjs.org` nicht freigegeben ist, es aber Projekte gibt (Node-Projekte brauchen sie für `pnpm install`) */
  hint: string | undefined;
}

/** Warnungen aus dem Ergebnis eines Workers. Ohne Ergebnis (älterer Worker, noch nicht geprüft) gibt es keine. */
export function netWarningsOf(t: TFunction, net: WorkerSettingsReport["sandboxNet"], hasProjects: boolean): NetWarnings {
  if (!net) return { lines: [], hint: undefined };
  const lines: string[] = [];
  if (net.error !== undefined) lines.push(t("net.warnError", { error: net.error }));
  for (const h of net.hosts) if (!h.ok) lines.push(t("net.warn", { host: h.host, reason: netReasonText(t, h.reason) }));
  return { lines, hint: !net.npmAllowed && hasProjects ? t("net.hintNoRegistry") : undefined };
}

/** Warnungen aller erreichbaren Worker, ohne Doppelte (für die Seitenleiste). */
export function netWarnings(t: TFunction, workers: readonly Pick<WorkerSettingsReport, "reachable" | "sandboxNet">[], hasProjects: boolean): NetWarnings {
  const lines = new Set<string>();
  const hints = new Set<string>();
  for (const w of workers) {
    if (!w.reachable) continue;
    const r = netWarningsOf(t, w.sandboxNet, hasProjects);
    r.lines.forEach((l) => lines.add(l));
    if (r.hint) hints.add(r.hint);
  }
  return { lines: [...lines], hint: [...hints][0] };
}

export interface WorkerNetInfo extends NetWarnings {
  /** Zeitpunkt der Prüfung, formatiert; leer ohne Ergebnis */
  checkedAt: string;
  /** Es gibt ein Ergebnis */
  known: boolean;
  /** Wildcard-Einträge, die sich nicht prüfen lassen */
  notChecked: string[];
}

export function workerNetInfo({ t, format }: I18nCtx, net: WorkerSettingsReport["sandboxNet"], hasProjects: boolean): WorkerNetInfo {
  const at = net ? new Date(net.checkedAt) : undefined;
  return {
    ...netWarningsOf(t, net, hasProjects),
    known: net !== undefined,
    checkedAt: at && !Number.isNaN(at.getTime()) ? format.dateTime(at) : "",
    notChecked: net?.hosts.filter((h) => h.reason === "not-checked").map((h) => h.host) ?? [],
  };
}
