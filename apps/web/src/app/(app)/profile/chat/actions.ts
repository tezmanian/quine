"use server";

import { revalidatePath } from "next/cache";
import * as api from "@/lib/api";
import { isChatService, type ChatBindCode } from "@/lib/chat-accounts";
import { getT } from "@/i18n/server";
import { errorText } from "@/i18n/translate";
import { ServerError } from "@/lib/server-client";

/** Ergebnis der Aktionen. `code` ist der Einmalcode: nur in diesem Zustand, einmal angezeigt; nie in Cookie, Speicher, Adresse oder Log. */
export interface ChatActionState {
  ok: boolean;
  message?: string;
  error?: string;
  code?: ChatBindCode;
}

const value = (form: FormData, key: string): string => {
  const v = form.get(key);
  return typeof v === "string" ? v : "";
};

const isRedirect = (error: unknown): boolean => typeof error === "object" && error !== null && String((error as { digest?: unknown }).digest ?? "").startsWith("NEXT_REDIRECT");

async function fail(error: unknown): Promise<ChatActionState> {
  if (isRedirect(error)) throw error;
  const { t } = await getT();
  if (error instanceof ServerError) return { ok: false, error: errorText(error, t) };
  return { ok: false, error: t("actions.unexpected") };
}

/** Fordert einen Einmalcode an (`POST /api/chat/bind-code`). Der Code geht nur in den Zustand, nie in eine Fehlermeldung. */
export async function issueChatCodeAction(_prev: ChatActionState | undefined, form: FormData): Promise<ChatActionState> {
  const { t } = await getT();
  const service = value(form, "service");
  if (!isChatService(service)) return { ok: false, error: t("chatAccounts.error.service") };
  let code: ChatBindCode;
  try {
    code = await api.issueChatBindCode(service);
  } catch (error) {
    return await fail(error);
  }
  return { ok: true, message: t("chatAccounts.codeIssued"), code };
}

export async function unbindChatAccountAction(_prev: ChatActionState | undefined, form: FormData): Promise<ChatActionState> {
  const { t } = await getT();
  const id = value(form, "id");
  if (id === "") return { ok: false, error: t("chatAccounts.error.missing") };
  try {
    await api.unbindChatAccount(id);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath("/profile/chat");
  return { ok: true, message: t("chatAccounts.unbound") };
}
