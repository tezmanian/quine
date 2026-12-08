import { type NextRequest } from "next/server";
import { guardTransfer } from "@/lib/transfer-guard";
import { exportErrorCode, fromFormFields } from "@/lib/transfer";
import { ServerError, serverFetchStream } from "@/lib/server-client";

export const dynamic = "force-dynamic";

/** Weiterleitung zur Seite mit festem Fehlercode (nie Servermeldung oder Werte); 303, damit der Browser mit GET weitermacht. */
function back(request: NextRequest, code: string, secret?: string): Response {
  const url = new URL("/admin/transfer", request.nextUrl.origin);
  url.searchParams.set("exportError", code);
  if (secret !== undefined && secret !== "") url.searchParams.set("secret", secret.slice(0, 200));
  return new Response(null, { status: 303, headers: { location: `${url.pathname}${url.search}`, "cache-control": "no-store" } });
}

/**
 * Export als Formular-POST: Der Browser speichert die Antwort direkt als Datei und behält die Seite. Datei, Dateiname und Länge
 * kommen als Strom vom Server (nicht im Arbeitsspeicher gesammelt). Jeder Fehler wird zur Weiterleitung mit festem Code.
 */
export async function POST(request: NextRequest): Promise<Response> {
  const guard = await guardTransfer(request);
  if (!guard.ok) return guard.response;
  let entries: [string, FormDataEntryValue][];
  try {
    entries = [...(await request.formData()).entries()];
  } catch {
    return back(request, "invalid_form");
  }
  const parsed = fromFormFields(entries);
  if (!parsed.ok) return back(request, parsed.code);
  try {
    const upstream = await serverFetchStream("/api/export", {
      method: "POST",
      body: JSON.stringify(parsed.request),
      headers: { "content-type": "application/json" },
      requireSession: true,
    });
    const headers = new Headers({ "cache-control": "no-store", "x-content-type-options": "nosniff", "content-type": "application/gzip" });
    for (const name of ["content-disposition", "content-length"]) {
      const value = upstream.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    if (!headers.has("content-disposition")) headers.set("content-disposition", `attachment; filename="quine-export-${new Date().toISOString().slice(0, 10)}.json.gz"`);
    return new Response(upstream.body, { status: 200, headers });
  } catch (error) {
    if (!(error instanceof ServerError)) {
      if (String((error as { digest?: unknown }).digest ?? "").startsWith("NEXT_REDIRECT")) return back(request, "unauthenticated");
      return back(request, "failed");
    }
    const code = exportErrorCode(error.status, error.code);
    const secrets = (error.details as { secrets?: unknown } | undefined)?.secrets;
    const names = Array.isArray(secrets) ? secrets.filter((s): s is string => typeof s === "string").join(", ") : undefined;
    return back(request, code, code === "secret_in_export" ? names : undefined);
  }
}
