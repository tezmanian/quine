"use server";

import { revalidatePath } from "next/cache";
import * as api from "@/lib/api";
import { addChannel, parseChannels, removeChannel, type ChannelError } from "@/lib/chat-channels";
import { getT } from "@/i18n/server";
import { errorText } from "@/i18n/translate";
import { ServerError } from "@/lib/server-client";
import type { SettingValue } from "@/lib/types";

export interface ChatChannelsState {
  ok: boolean;
  message?: string;
  error?: string;
}

const value = (form: FormData, key: string): string => {
  const v = form.get(key);
  return typeof v === "string" ? v : "";
};

const isRedirect = (error: unknown): boolean => typeof error === "object" && error !== null && String((error as { digest?: unknown }).digest ?? "").startsWith("NEXT_REDIRECT");

/** Eigener Wert von `chat.channels` im Projekt (`own`, sonst vererbt `value`); alles andere als Text zählt als leer. */
const textOf = (v: SettingValue | null | undefined): string => (typeof v === "string" ? v : "");

/**
 * Fügt einen Kanal hinzu (`op` = `add`) oder entfernt ihn (`remove`) und speichert den Wert von `chat.channels` über die Einstellungen des Projekts.
 * Der aktuelle Wert wird erst hier frisch gelesen (so überschreibt der Abschnitt keine Änderung aus der Einstellungsseite, die schon gespeichert ist);
 * Kanäle anderer Projekte werden vor dem Speichern geprüft. Das Recht prüft der Server.
 */
export async function changeChatChannelAction(_prev: ChatChannelsState | undefined, form: FormData): Promise<ChatChannelsState> {
  const { t } = await getT();
  const projectId = value(form, "projectId");
  const channel = value(form, "channel");
  const op = value(form, "op");
  if (projectId === "" || (op !== "add" && op !== "remove")) return { ok: false, error: t("chatChannels.error.missing") };
  try {
    const current = await api.getProjectSettings(projectId);
    const entry = current.settings.find((s) => s.key === "chat.channels");
    const currentValue = textOf(entry?.own ?? entry?.value);
    let next: string;
    if (op === "remove") {
      next = removeChannel(currentValue, channel);
    } else {
      const others = await otherChannels(projectId);
      const change = addChannel(currentValue, channel, others);
      if (!change.ok) return { ok: false, error: errorFor(change.error, change.project, t) };
      next = change.value;
    }
    await api.patchProjectSettings(projectId, { "chat.channels": next });
  } catch (error) {
    if (isRedirect(error)) throw error;
    if (error instanceof ServerError) return { ok: false, error: errorText(error, t) };
    return { ok: false, error: t("actions.unexpected") };
  }
  revalidatePath(`/projects/${projectId}`);
  return { ok: true, message: op === "add" ? t("chatChannels.added") : t("chatChannels.removed") };
}

/** Kanäle der anderen Projekte (nur lesbare; ein Fehler bei einem Projekt lässt es aus) */
async function otherChannels(projectId: string): Promise<Array<{ name: string; channels: string[] }>> {
  const projects = (await api.listProjects()).filter((p) => p.id !== projectId);
  const found = await Promise.all(
    projects.map(async (p) => {
      try {
        const entry = (await api.getProjectSettings(p.id)).settings.find((s) => s.key === "chat.channels");
        return { name: p.name, channels: parseChannels(textOf(entry?.own ?? entry?.value)) };
      } catch {
        return { name: p.name, channels: [] as string[] };
      }
    }),
  );
  return found.filter((f) => f.channels.length > 0);
}

function errorFor(error: ChannelError, project: string | undefined, t: Awaited<ReturnType<typeof getT>>["t"]): string {
  return error === "conflict" ? t("chatChannels.error.conflict", { project: project ?? "" }) : t(`chatChannels.error.${error}`);
}
