"use client";

import { useActionState } from "react";
import { changeChatChannelAction } from "@/app/(app)/projects/[id]/chat-channels-actions";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n/provider";
import { MAX_CHAT_CHANNELS, splitChannel } from "@/lib/chat-channels";
import { FormFeedback } from "./form-feedback";

/**
 * Abschnitt „Chat-Kanäle“ eines Projekts (Entscheidung 0042, Baustein F): die Kanäle aus `chat.channels` als Liste, Hinzufügen mit
 * Formatprüfung und Entfernen. Gespeichert wird über die Einstellung des Projekts; ohne Recht nur die Liste.
 */
export function ChatChannels({ projectId, channels, enabled, canEdit }: { projectId: string; channels: string[]; enabled: boolean; canEdit: boolean }) {
  const { t } = useI18n();
  const [state, action, pending] = useActionState(changeChatChannelAction, undefined);
  return (
    <section className="space-y-3 rounded-md border p-4" data-testid="chat-channels">
      <h2 className="text-lg font-medium">{t("chatChannels.title")}</h2>
      <p className="text-sm text-muted-foreground">{t("chatChannels.intro")}</p>
      {!enabled && (
        <Alert data-testid="chat-disabled-hint">{t("chatChannels.disabled")}</Alert>
      )}
      {channels.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="no-chat-channels">
          {t("chatChannels.none")}
        </p>
      ) : (
        <ul className="space-y-1" data-testid="chat-channel-list">
          {channels.map((channel) => {
            const { service, id } = splitChannel(channel);
            return (
              <li key={channel} className="flex items-center gap-3" data-testid={`chat-channel-${channel}`}>
                <span className="text-sm font-medium">{service}</span>
                <code className="font-mono text-sm">{id}</code>
                {canEdit && (
                  <form action={action}>
                    <input type="hidden" name="projectId" value={projectId} />
                    <input type="hidden" name="op" value="remove" />
                    <input type="hidden" name="channel" value={channel} />
                    <Button type="submit" size="sm" variant="outline" disabled={pending} data-testid={`remove-chat-channel-${channel}`}>
                      {t("chatChannels.remove")}
                    </Button>
                  </form>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {canEdit ? (
        <form action={action} className="space-y-2" data-testid="add-chat-channel-form">
          <input type="hidden" name="projectId" value={projectId} />
          <input type="hidden" name="op" value="add" />
          <div className="space-y-1">
            <Label htmlFor="chat-channel">{t("chatChannels.channel")}</Label>
            <Input id="chat-channel" name="channel" required maxLength={140} autoComplete="off" placeholder="telegram:-1001234567890" />
          </div>
          <p className="text-sm text-muted-foreground">{t("chatChannels.hint", { max: MAX_CHAT_CHANNELS })}</p>
          <Button type="submit" disabled={pending} data-testid="add-chat-channel">
            {t("chatChannels.add")}
          </Button>
        </form>
      ) : (
        <p className="text-sm text-muted-foreground">{t("chatChannels.readOnly")}</p>
      )}
      <FormFeedback state={state} />
    </section>
  );
}
