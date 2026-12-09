import { NextResponse, type NextRequest } from "next/server";
import { getT } from "@/i18n/server";
import { errorText } from "@/i18n/translate";
import { guardTransfer } from "@/lib/transfer-guard";
import { ServerError, serverFetchStream } from "@/lib/server-client";

export const dynamic = "force-dynamic";

/** Vorschau: die rohe gzip-Datei geht als Strom an den Server (nicht im Arbeitsspeicher gesammelt), die Antwort ist JSON. */
export async function POST(request: NextRequest): Promise<Response> {
  const guard = await guardTransfer(request);
  if (!guard.ok) return guard.response;
  const { t } = await getT();
  try {
    const length = request.headers.get("content-length");
    const upstream = await serverFetchStream("/api/import/preview", {
      method: "POST",
      ...(request.body === null ? {} : { body: request.body }),
      headers: { "content-type": "application/gzip", ...(length === null ? {} : { "content-length": length }) },
      // Beim Upload kann die Vorschau länger dauern als die üblichen 30 s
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
    return NextResponse.json({ error: { code: "error", message: t("transfer.error.previewFailed") } }, { status: 502 });
  }
}
