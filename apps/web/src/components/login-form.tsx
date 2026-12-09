"use client";

import { useActionState, useState } from "react";
import { formLoginAction, loginAction } from "@/app/actions";
import { useT } from "@/i18n/provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FormFeedback } from "./form-feedback";

export function LoginForm({ next }: { next: string }) {
  const t = useT();
  const [state, action, pending] = useActionState(loginAction, undefined);
  return (
    <form action={action} className="space-y-3" data-testid="login-form">
      <input type="hidden" name="next" value={next} />
      <div className="space-y-1">
        <Label htmlFor="password">{t("auth.password")}</Label>
        <Input id="password" name="password" type="password" required autoComplete="current-password" autoFocus />
      </div>
      <FormFeedback state={state} />
      <Button type="submit" disabled={pending}>
        {pending ? t("auth.checking") : t("auth.signIn")}
      </Button>
    </form>
  );
}

/** Anbieter mit `kind: form`: die Felder kommen aus `start`; Ziel der Aktion ist `complete`. */
export function ProviderForm({ provider, title, fields, next }: { provider: string; title: string; fields: { name: string; label: string; type: "text" | "password" }[]; next: string }) {
  const t = useT();
  const [state, action, pending] = useActionState(formLoginAction, undefined);
  // React setzt ein Formular nach einer Aktion zurück. Textfelder (Benutzername) sind deshalb kontrolliert und bleiben nach einem
  // Fehlversuch stehen; Passwortfelder bleiben unkontrolliert und werden geleert.
  const [texts, setTexts] = useState<Record<string, string>>({});
  return (
    <form action={action} className="space-y-3" data-testid={`login-form-${provider}`}>
      <input type="hidden" name="provider" value={provider} />
      <input type="hidden" name="next" value={next} />
      {fields.map((f) => (
        <div key={f.name} className="space-y-1">
          <Label htmlFor={`${provider}-${f.name}`}>{f.label}</Label>
          {f.type === "password" ? (
            <Input id={`${provider}-${f.name}`} name={f.name} type="password" required autoComplete="current-password" />
          ) : (
            <Input
              id={`${provider}-${f.name}`}
              name={f.name}
              type="text"
              required
              autoComplete="username"
              value={texts[f.name] ?? ""}
              onChange={(e) => setTexts((t) => ({ ...t, [f.name]: e.target.value }))}
            />
          )}
        </div>
      ))}
      <FormFeedback state={state} />
      <Button type="submit" disabled={pending}>
        {pending ? t("auth.checking") : t("auth.signInWith", { provider: title })}
      </Button>
    </form>
  );
}
