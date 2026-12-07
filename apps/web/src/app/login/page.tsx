import { LoginForm, ProviderForm } from "@/components/login-form";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { getProviders, startLogin } from "@/lib/api";
import { callbackUrl, safeNext } from "@/lib/auth";
import { getAuthState } from "@/lib/auth-mode";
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
  const params = await searchParams;
  const next = safeNext(params.next);
  const state = await getAuthState();
  const error = params.error ? params.error.slice(0, 300) : undefined;
  return (
    <div className="max-w-sm space-y-4">
      <h1 className="text-2xl font-semibold">Anmelden</h1>
      {error && (
        <Alert variant="destructive" data-testid="login-error">
          {error}
        </Alert>
      )}
      {state === "unknown" && (
        <Alert variant="warning" data-testid="login-unreachable">
          Der Server ist nicht erreichbar. Die Anmeldung ist möglich, sobald er antwortet; bitte die Seite danach neu laden.
        </Alert>
      )}
      {state === "inactive" && <LoginForm next={next} />}
      {state === "active" && <Providers next={next} />}
    </div>
  );
}

async function Providers({ next }: { next: string }) {
  let providers: ProviderInfo[];
  try {
    providers = await getProviders();
  } catch {
    return <Alert variant="warning">Die Anmeldeanbieter konnten nicht geladen werden. Bitte die Seite neu laden.</Alert>;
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
              Mit {p.displayName} anmelden
            </Button>
          </form>
        ) : p.kind === "form" ? (
          <ProviderForm key={p.id} provider={p.id} title={p.displayName} fields={fields} next={next} />
        ) : (
          <div key={p.id} className="space-y-1">
            <Button type="button" disabled data-testid={`login-${p.id}`}>
              Mit {p.displayName} anmelden
            </Button>
            <p className="text-xs text-muted-foreground">Der Anbieter antwortet gerade nicht. Bitte später noch einmal versuchen.</p>
          </div>
        ),
      )}
      {entries.length === 0 && <p className="text-sm text-muted-foreground">Kein Anmeldeanbieter verfügbar.</p>}
    </div>
  );
}
