import type { I18nCtx } from "@/i18n/ctx";
import type { SettingsHistoryEntry } from "./types";

/**
 * Prompts je Rolle (Entscheidung 0029, Baustein A): Hilfen für die Anzeige auf der Projektseite. Der Prompt besteht aus dem festen
 * Rahmen (nur lesend), dem Teil aus `.quine/prompts/<rolle>.md` im Standard-Branch (hier nur als Pfad mit Link: der Server liest das
 * Repo nicht) und dem Teil aus der Einstellung `prompts.<rolle>` (bearbeitbar).
 */

export const PROMPT_ROLES = ["planner", "implementer", "reviewer"] as const;
export type PromptRole = (typeof PROMPT_ROLES)[number];

/** Schlüssel der Einstellung zur Rolle */
export const promptKey = (role: PromptRole): string => `prompts.${role}`;

/** Rolle zum Schlüssel einer Einstellung (`prompts.<rolle>`) oder `undefined` */
export function roleOfKey(key: string): PromptRole | undefined {
  return PROMPT_ROLES.find((r) => promptKey(r) === key);
}

export const repoPromptPath = (role: PromptRole): string => `.quine/prompts/${role}.md`;

/** Link zur Datei im Repo (`<url>/blob/HEAD/<pfad>`, wie GitHub und GitLab ihn kennen); ohne http(s)-URL `undefined`. */
export function repoPromptLink(repoUrl: string | undefined, role: PromptRole): string | undefined {
  if (!repoUrl) return undefined;
  let url: URL;
  try {
    url = new URL(repoUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  const path = url.pathname.replace(/\/+$/, "").replace(/\.git$/, "");
  if (path === "") return undefined;
  return `${url.origin}${path}/blob/HEAD/${repoPromptPath(role)}`;
}

/** Zeile im Verlauf: „Ada, 10.12.2026 14:03: geändert (123 Zeichen)“ bzw. „… zurückgesetzt“ */
export function historyLine(entry: SettingsHistoryEntry, { t, format }: I18nCtx): string {
  const what = entry.action === "reset" ? t("prompts.history.reset") : t("prompts.history.set", { length: entry.length ?? 0 });
  return t("prompts.history.line", { by: entry.by, at: format.dateTime(entry.at), what });
}

/** Die letzten Einträge zu einer Rolle, neueste zuerst */
export function historyOfRole(entries: readonly SettingsHistoryEntry[], role: PromptRole, limit = 5): SettingsHistoryEntry[] {
  return entries.filter((e) => e.key === promptKey(role)).slice(0, limit);
}
