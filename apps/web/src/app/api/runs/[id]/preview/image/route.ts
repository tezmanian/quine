import { NextResponse, type NextRequest } from "next/server";
import { ServerError, serverFetchStream } from "@/lib/server-client";

export const dynamic = "force-dynamic";

/**
 * Ein Vorschau-Bild (`?path=preview/after/….png`). Nur PNG: Der Server prüft Pfad und Signatur; diese Route setzt Typ und
 * Schutz-Header selbst (nosniff, CSP sandbox, no-store) und reicht nur den Inhalt durch.
 */
export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse | Response> {
  const { id } = await context.params;
  const path = request.nextUrl.searchParams.get("path") ?? "";
  try {
    const upstream = await serverFetchStream(`/api/runs/${encodeURIComponent(id)}/preview/image?path=${encodeURIComponent(path)}`);
    const headers = new Headers({ "content-type": "image/png", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "sandbox", "content-disposition": "inline" });
    const length = upstream.headers.get("content-length");
    if (length !== null && /^\d+$/.test(length)) headers.set("content-length", length);
    return new Response(upstream.body, { status: 200, headers });
  } catch (error) {
    const status = error instanceof ServerError && error.status > 0 ? error.status : 502;
    return NextResponse.json({ error: error instanceof Error ? error.message : "Fehler" }, { status, headers: { "cache-control": "no-store" } });
  }
}
