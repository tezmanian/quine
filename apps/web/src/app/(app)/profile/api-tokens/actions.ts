"use server";

import { revalidatePath } from "next/cache";
import * as api from "@/lib/api";
import { parseTokenForm } from "@/lib/api-tokens";
import { getT } from "@/i18n/server";
import { errorText } from "@/i18n/translate";
import { ServerError } from "@/lib/server-client";
import type { UserRoleName } from "@/lib/types";

/** Ergebnis der Aktionen. `token` ist das Klartext-Token: nur in diesem Zustand, einmal angezeigt; nie in Cookie, Speicher oder Adresse. */
export interface TokenActionState {
  ok: boolean;
  message?: string;
  error?: string;
  token?: string;
  tokenName?: string;
}

const value = (form: FormData, key: string): string => {
  const v = form.get(key);
  return typeof v === "string" ? v : "";
};

const isRedirect = (error: unknown): boolean => typeof error === "object" && error !== null && String((error as { digest?: unknown }).digest ?? "").startsWith("NEXT_REDIRECT");

async function fail(error: unknown): Promise<TokenActionState> {
  if (isRedirect(error)) throw error;
  const { t } = await getT();
  if (error instanceof ServerError) return { ok: false, error: errorText(error, t) };
  return { ok: false, error: t("actions.unexpected") };
}

/** Legt ein Token an. Die eigene Rolle (`ownRole`) begrenzt die Auswahl; der Server prüft dasselbe noch einmal. */
export async function createApiTokenAction(ownRole: UserRoleName, _prev: TokenActionState | undefined, form: FormData): Promise<TokenActionState> {
  const { t } = await getT();
  const parsed = parseTokenForm({ name: value(form, "name"), role: value(form, "role"), days: value(form, "days") }, ownRole);
  if (!parsed.ok) return { ok: false, error: t(`apiTokens.error.${parsed.error}`) };
  let created;
  try {
    created = await api.createApiToken(parsed.body);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath("/profile/api-tokens");
  return { ok: true, message: t("apiTokens.created"), token: created.token, tokenName: created.info.name };
}

export async function revokeApiTokenAction(_prev: TokenActionState | undefined, form: FormData): Promise<TokenActionState> {
  const { t } = await getT();
  const id = value(form, "id");
  if (id === "") return { ok: false, error: t("apiTokens.error.missing") };
  try {
    await api.revokeApiToken(id);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath("/profile/api-tokens");
  return { ok: true, message: t("apiTokens.revoked") };
}
