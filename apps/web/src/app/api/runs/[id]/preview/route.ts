import { NextResponse, type NextRequest } from "next/server";
import { serverFetch, ServerError } from "@/lib/server-client";
import type { PreviewData } from "@/lib/preview";

export const dynamic = "force-dynamic";

/** Manifest und Bildliste der Vorschau eines Laufs. Der Browser spricht nie selbst mit dem Server: Das UI-Token bleibt hier. */
export async function GET(_request: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const { id } = await context.params;
  try {
    return NextResponse.json(await serverFetch<PreviewData>(`/api/runs/${encodeURIComponent(id)}/preview`), { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const status = error instanceof ServerError && error.status > 0 ? error.status : 502;
    return NextResponse.json({ error: error instanceof Error ? error.message : "Fehler" }, { status, headers: { "cache-control": "no-store" } });
  }
}
