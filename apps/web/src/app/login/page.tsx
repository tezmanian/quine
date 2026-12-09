import { LoginForm, ProviderForm } from "@/components/login-form";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { getProviders, startLogin } from "@/lib/api";
import { callbackUrl, safeNext } from "@/lib/auth";
import { getAuthState } from "@/lib/auth-mode";
import { LanguageSwitch } from "@/components/language-switch";
import { getT } from "@/i18n/server";
import { headers } from "next/headers";
import type { ProviderInfo, StartLoginResult } from "@/lib/types";

export const dynamic = "force-dynamic";

/** Felder eines Anbieters mit Formular (`start` hat bei `form` keine Nebenwirkung). */
async function formFields(provider: ProviderInfo): Promise<Extract<StartLoginResult, { kind: "form" }>["fields"]> {
  const h = await headers();
  const url = callbackUrl(provider.id, process.env, h.get("x-forwarded-host") ?? h.get("host"), h.get("x-forwarded-proto"));
  const result = await startLogin(provider.id, url);
  return result.kind === "form" ? result.fields : [];
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string; error?: string }> }) {
  const { t } = await getT();
  const params = await searchParams;
  const next = safeNext(params.next);
  const state = await getAuthState();
  const error = params.error ? params.error.slice(0, 300) : undefined;
  return (
    <main className="mx-auto max-w-sm space-y-4 px-4 py-12">
      <h1 className="text-2xl font-semibold">{t("auth.signIn")}</h1>
      {error && (
        <Alert variant="destructive" data-testid="login-error">
          {error}
        </Alert>
      )}
      {state === "unknown" && (
        <Alert variant="warning" data-testid="login-unreachable">
          {t("auth.serverUnreachable")}
        </Alert>
      )}
      {state === "inactive" && <LoginForm next={next} />}
      {state === "active" && <Providers next={next} />}
      <LanguageSwitch />
    </main>
  );
}

async function Providers({ next }: { next: string }) {
  const { t } = await getT();
  let providers: ProviderInfo[];
  try {
    providers = await getProviders();
  } catch {
    return <Alert variant="warning">{t("auth.providersFailed")}</Alert>;
  }
  const entries = await Promise.all(providers.map(async (p) => ({ p, fields: p.kind === "form" ? await formFields(p).catch(() => []) : [] })));
  return (
    <div className="space-y-4" data-testid="providers">
      {entries.map(({ p, fields }) =>
        p.kind === "redirect" ? (
          // Normales GET-Formular auf einen Route Handler: echte Navigation zum Anbieter (siehe auth/start/[provider]/route.ts)
          <form key={p.id} method="get" action={`/auth/start/${encodeURIComponent(p.id)}`}>
            <input type="hidden" name="next" value={next} />
            <Button type="submit" data-testid={`login-${p.id}`}>
              {t("auth.signInWith", { provider: p.displayName })}
            </Button>
          </form>
        ) : (
          <ProviderForm key={p.id} provider={p.id} title={p.displayName} fields={fields} next={next} />
        ),
      )}
      {entries.length === 0 && <p className="text-sm text-muted-foreground">{t("auth.noProvider")}</p>}
    </div>
  );
}
