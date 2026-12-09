import { NextResponse, type NextRequest } from "next/server";
import { getT } from "@/i18n/server";
import { errorText } from "@/i18n/translate";
import { guardTransfer } from "@/lib/transfer-guard";
import { ServerError, serverFetchStream } from "@/lib/server-client";

export const dynamic = "force-dynamic";

/** Anwenden: `{ importId, decisions }` als JSON an den Server; die Antwort ist der Bericht. */
export async function POST(request: NextRequest): Promise<Response> {
  const guard = await guardTransfer(request);
  if (!guard.ok) return guard.response;
  const { t } = await getT();
  let text: string;
  try {
    text = await request.text();
  } catch {
    return NextResponse.json({ error: { code: "invalid_body", message: t("errors.invalid_body") } }, { status: 400 });
  }
  try {
    const upstream = await serverFetchStream("/api/import", {
      method: "POST",
      body: text,
      headers: { "content-type": "application/json" },
      // Das Anwenden kann bei großen Dateien dauern
      timeoutMs: 15 * 60_000,
      requireSession: true,
    });
    return NextResponse.json(await upstream.json(), { headers: { "cache-control": "no-store" } });
  } catch (error) {
    if (error instanceof ServerError) {
      return NextResponse.json({ error: { code: error.code, message: errorText(error, t) } }, { status: error.status > 0 ? error.status : 502, headers: { "cache-control": "no-store" } });
    }
    if (String((error as { digest?: unknown }).digest ?? "").startsWith("NEXT_REDIRECT")) {
      return NextResponse.json({ error: { code: "unauthenticated", message: t("transfer.error.sessionExpired") } }, { status: 401 });
    }
    return NextResponse.json({ error: { code: "error", message: t("transfer.error.importFailed") } }, { status: 502 });
  }
}
