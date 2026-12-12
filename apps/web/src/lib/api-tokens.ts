import type { UserRoleName } from "./types";

/** Persönliche API-Tokens (Entscheidung 0032); gespiegelt von `apps/server/src/api-tokens.ts`. Nie mit Hash oder Klartext. */
export interface ApiTokenView {
  id: string;
  name: string;
  userId: string;
  /** Anzeigename des Besitzers (nur in der Liste eines Admins) */
  ownerName?: string;
  role: UserRoleName;
  createdAt: string;
  expiresAt: string;
  lastUsedAt?: string;
  expired: boolean;
}

export interface CreatedApiToken {
  /** Klartext, steht nur in dieser einen Antwort */
  token: string;
  info: ApiTokenView;
}

export const MAX_TOKEN_DAYS = 90;
export const DEFAULT_TOKEN_DAYS = 30;
export const MAX_TOKEN_NAME = 100;

const ORDER: readonly UserRoleName[] = ["viewer", "member", "maintainer", "admin"];

/** Rollen, die ein Token höchstens haben darf: bis zur eigenen Rolle (Standard: viewer). Der Server prüft dasselbe. */
export const allowedTokenRoles = (own: UserRoleName): UserRoleName[] => ORDER.slice(0, ORDER.indexOf(own) + 1);

export type TokenFormError = "name" | "role" | "days";

/** Prüft das Formular: Name Pflicht, Rolle höchstens die eigene, Ablauf 1 bis 90 Tage. */
export function parseTokenForm(
  values: { name: string; role: string; days: string },
  ownRole: UserRoleName,
): { ok: true; body: { name: string; role: UserRoleName; expiresInDays: number } } | { ok: false; error: TokenFormError } {
  const name = values.name.trim();
  if (name === "" || name.length > MAX_TOKEN_NAME) return { ok: false, error: "name" };
  const role = values.role === "" ? "viewer" : values.role;
  if (!(allowedTokenRoles(ownRole) as string[]).includes(role)) return { ok: false, error: "role" };
  const days = values.days.trim() === "" ? DEFAULT_TOKEN_DAYS : Number(values.days);
  if (!Number.isInteger(days) || days < 1 || days > MAX_TOKEN_DAYS) return { ok: false, error: "days" };
  return { ok: true, body: { name, role: role as UserRoleName, expiresInDays: days } };
}
