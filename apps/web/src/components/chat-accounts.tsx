"use client";

import { useActionState, useState } from "react";
import { issueChatCodeAction, unbindChatAccountAction, type ChatActionState } from "@/app/(app)/profile/chat/actions";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n/provider";
import { BIND_CODE_MINUTES, type ChatAccountView } from "@/lib/chat-accounts";
import { FormFeedback } from "./form-feedback";

/** Der Einmalcode, genau so lange, wie der Zustand der Aktion ihn hält (nur Arbeitsspeicher dieser Komponente). */
function ShownCode({ state }: { state: ChatActionState | undefined }) {
  const { t, format } = useI18n();
  if (!state?.ok || !state.code) return null;
  const { code, service, expiresAt } = state.code;
  return (
    <Alert variant="warning" data-testid="chat-code-box">
      <p className="font-medium">{t("chatAccounts.shownOnce", { service })}</p>
      <p className="mt-2">
        <code className="select-all break-all rounded bg-muted px-2 py-1 font-mono text-lg" data-testid="chat-code-value">
          {code}
        </code>
      </p>
      <p className="mt-2 text-sm" data-testid="chat-code-hint">
        {t("chatAccounts.codeHint", { minutes: BIND_CODE_MINUTES, until: format.dateTime(expiresAt) })}
      </p>
    </Alert>
  );
}

/** Formular „Konto binden“: Dienst wählen, Code anfordern; der Code geht als Direktnachricht an den Bot. */
export function IssueChatCodeForm({ services }: { services: string[] }) {
  const { t } = useI18n();
  const [state, action, pending] = useActionState(issueChatCodeAction, undefined);
  const [service, setService] = useState(services[0] ?? "");
  return (
    <form action={action} className="space-y-3 rounded-md border p-4" data-testid="issue-chat-code-form">
      <h2 className="text-lg font-medium">{t("chatAccounts.issueTitle")}</h2>
      <div className="space-y-1">
        <Label htmlFor="chat-service">{t("chatAccounts.service")}</Label>
        <NativeSelect id="chat-service" name="service" value={service} onChange={(event) => setService(event.target.value)}>
          {services.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </NativeSelect>
      </div>
      <p className="text-sm text-muted-foreground">{t("chatAccounts.howTo")}</p>
      <Button type="submit" disabled={pending || service === ""} data-testid="issue-chat-code">
        {pending ? t("chatAccounts.issuing") : t("chatAccounts.issue")}
      </Button>
      <FormFeedback state={state?.code ? undefined : state} />
      <ShownCode state={state} />
    </form>
  );
}

/** Eine Zeile der Liste mit „Lösen“ (mit Bestätigung). */
export function ChatAccountRow({ account }: { account: ChatAccountView }) {
  const { t } = useI18n();
  const [state, action, pending] = useActionState(unbindChatAccountAction, undefined);
  const label = account.name ? `${account.name} (${account.subject})` : account.subject;
  return (
    <tr className="border-b align-top" data-testid={`chat-account-row-${account.id}`}>
      <td className="py-2 pr-3 font-medium">{account.service}</td>
      <td className="py-2 pr-3">{label}</td>
      <td className="py-2">
        <form
          action={action}
          onSubmit={(event) => {
            if (!window.confirm(t("chatAccounts.confirmUnbind", { service: account.service, account: label }))) event.preventDefault();
          }}
        >
          <input type="hidden" name="id" value={account.id} />
          <Button type="submit" size="sm" variant="outline" disabled={pending} data-testid={`unbind-chat-account-${account.id}`}>
            {t("chatAccounts.unbind")}
          </Button>
        </form>
        <FormFeedback state={state?.ok ? undefined : state} />
      </td>
    </tr>
  );
}
