"use server";

import { revalidatePath } from "next/cache";
import * as api from "@/lib/api";
import { getT } from "@/i18n/server";
import { errorText } from "@/i18n/translate";
import { ServerError } from "@/lib/server-client";
import { MAX_VIEW_NAME, VIEW_SCOPES, canonicalQuery, type SavedView, type ViewScope } from "@/lib/saved-views";

/** Ergebnis der Aktionen für gespeicherte Ansichten. */
export interface ViewActionState {
  ok: boolean;
  error?: string;
  view?: SavedView;
}

const isRedirect = (error: unknown): boolean => typeof error === "object" && error !== null && String((error as { digest?: unknown }).digest ?? "").startsWith("NEXT_REDIRECT");

async function run(job: () => Promise<SavedView | undefined>, scope: ViewScope | undefined): Promise<ViewActionState> {
  try {
    const view = await job();
    revalidatePath(scope === "archive" ? "/tasks" : "/board");
    return { ok: true, ...(view ? { view } : {}) };
  } catch (error) {
    if (isRedirect(error)) throw error;
    const { t } = await getT();
    return { ok: false, error: error instanceof ServerError ? errorText(error, t) : t("actions.unexpected") };
  }
}

const cleanName = (name: string): string => name.trim();

/** Speichert die aktuellen Parameter (kanonisch, ohne `page`) unter einem Namen. */
export async function saveViewAction(scope: ViewScope, name: string, query: Record<string, string>, isDefault: boolean): Promise<ViewActionState> {
  const { t } = await getT();
  const clean = cleanName(name);
  if (!VIEW_SCOPES.includes(scope) || clean === "" || clean.length > MAX_VIEW_NAME) return { ok: false, error: t("savedViews.error.name", { max: MAX_VIEW_NAME }) };
  return run(() => api.createSavedView({ name: clean, scope, query: canonicalQuery(scope, new URLSearchParams(query)), isDefault }), scope);
}

export async function renameViewAction(scope: ViewScope, id: string, name: string): Promise<ViewActionState> {
  const { t } = await getT();
  const clean = cleanName(name);
  if (clean === "" || clean.length > MAX_VIEW_NAME) return { ok: false, error: t("savedViews.error.name", { max: MAX_VIEW_NAME }) };
  return run(() => api.updateSavedView(id, { name: clean }), scope);
}

export async function setDefaultViewAction(scope: ViewScope, id: string, isDefault: boolean): Promise<ViewActionState> {
  return run(() => api.updateSavedView(id, { isDefault }), scope);
}

export async function deleteViewAction(scope: ViewScope, id: string): Promise<ViewActionState> {
  return run(async () => {
    await api.deleteSavedView(id);
    return undefined;
  }, scope);
}
