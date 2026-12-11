"use client";

import { useActionState, useState } from "react";
import { createApiTokenAction, revokeApiTokenAction, type TokenActionState } from "@/app/(app)/profile/api-tokens/actions";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n/provider";
import { DEFAULT_TOKEN_DAYS, MAX_TOKEN_DAYS, MAX_TOKEN_NAME, allowedTokenRoles, type ApiTokenView } from "@/lib/api-tokens";
import { roleLabel } from "@/lib/permissions";
import type { UserRoleName } from "@/lib/types";
import { FormFeedback } from "./form-feedback";

/** Das Klartext-Token genau so lange, wie der Zustand der Aktion es hält (nur Arbeitsspeicher dieser Komponente). */
function ShownToken({ state }: { state: TokenActionState | undefined }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  if (!state?.ok || !state.token) return null;
  const token = state.token;
  return (
    <Alert variant="warning" data-testid="api-token-box">
      <p className="font-medium">{t("apiTokens.shownOnce", { name: state.tokenName ?? "" })}</p>
      <p className="mt-2 flex flex-wrap items-center gap-2">
        <code className="select-all break-all rounded bg-muted px-2 py-1 font-mono" data-testid="api-token-value">
          {token}
        </code>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="copy-api-token"
          onClick={() => {
            void navigator.clipboard?.writeText(token).then(() => setCopied(true));
          }}
        >
          {copied ? t("apiTokens.copied") : t("apiTokens.copy")}
        </Button>
      </p>
      <p className="mt-2 text-sm">{t("apiTokens.shownHint")}</p>
    </Alert>
  );
}

/** Formular „Token anlegen“: Name, Höchstrolle bis zur eigenen Rolle, Ablauf bis 90 Tage. */
export function CreateApiTokenForm({ ownRole }: { ownRole: UserRoleName }) {
  const { t } = useI18n();
  const [state, action, pending] = useActionState(createApiTokenAction.bind(null, ownRole), undefined);
  return (
    <form action={action} className="space-y-3 rounded-md border p-4" data-testid="create-api-token-form">
      <h2 className="text-lg font-medium">{t("apiTokens.createTitle")}</h2>
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1">
          <Label htmlFor="token-name">{t("apiTokens.name")}</Label>
          <Input id="token-name" name="name" required maxLength={MAX_TOKEN_NAME} autoComplete="off" placeholder={t("apiTokens.namePlaceholder")} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="token-role">{t("apiTokens.role")}</Label>
          <NativeSelect id="token-role" name="role" defaultValue="viewer">
            {allowedTokenRoles(ownRole).map((r) => (
              <option key={r} value={r}>
                {roleLabel(r, t)}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="token-days">{t("apiTokens.days")}</Label>
          <Input id="token-days" name="days" type="number" min={1} max={MAX_TOKEN_DAYS} defaultValue={DEFAULT_TOKEN_DAYS} required />
        </div>
      </div>
      <p className="text-sm text-muted-foreground">{t("apiTokens.roleHint")}</p>
      <Button type="submit" disabled={pending} data-testid="create-api-token">
        {pending ? t("apiTokens.creating") : t("apiTokens.create")}
      </Button>
      <FormFeedback state={state} />
      <ShownToken state={state} />
    </form>
  );
}

/** Eine Zeile der Liste mit „Widerrufen“ (mit Bestätigung). */
export function ApiTokenRow({ token, showOwner }: { token: ApiTokenView; showOwner: boolean }) {
  const { t, format } = useI18n();
  const [state, action, pending] = useActionState(revokeApiTokenAction, undefined);
  return (
    <tr className="border-b align-top" data-testid={`api-token-row-${token.name}`}>
      <td className="py-2 pr-3 font-medium">{token.name}</td>
      {showOwner && <td className="py-2 pr-3">{token.ownerName ?? token.userId}</td>}
      <td className="py-2 pr-3">{roleLabel(token.role, t)}</td>
      <td className="py-2 pr-3">
        {format.dateTime(token.expiresAt)}
        {token.expired && (
          <Badge variant="secondary" className="ml-2">
            {t("apiTokens.expired")}
          </Badge>
        )}
      </td>
      <td className="py-2 pr-3">{token.lastUsedAt ? format.dateTime(token.lastUsedAt) : t("apiTokens.neverUsed")}</td>
      <td className="py-2">
        <form
          action={action}
          onSubmit={(event) => {
            if (!window.confirm(t("apiTokens.confirmRevoke", { name: token.name }))) event.preventDefault();
          }}
        >
          <input type="hidden" name="id" value={token.id} />
          <Button type="submit" size="sm" variant="outline" disabled={pending} data-testid={`revoke-api-token-${token.name}`}>
            {t("apiTokens.revoke")}
          </Button>
        </form>
        <FormFeedback state={state?.ok ? undefined : state} />
      </td>
    </tr>
  );
}
