import { NextResponse, type NextRequest } from "next/server";
import { ServerError, serverFetchStream } from "@/lib/server-client";

export const dynamic = "force-dynamic";

/**
 * Download des Patches eines gescheiterten Laufs. Der Browser spricht nie selbst mit dem Server: Das UI-Token bleibt hier,
 * der Inhalt wird als Strom durchgereicht (nicht im Arbeitsspeicher gesammelt).
 */
export async function GET(_request: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse | Response> {
  const { id } = await context.params;
  try {
    const upstream = await serverFetchStream(`/api/runs/${encodeURIComponent(id)}/patch`);
    const headers = new Headers({ "cache-control": "no-store", "x-content-type-options": "nosniff", "content-type": "application/octet-stream" });
    for (const name of ["content-disposition", "content-length"]) {
      const value = upstream.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    return new Response(upstream.body, { status: 200, headers });
  } catch (error) {
    const status = error instanceof ServerError && error.status > 0 ? error.status : 502;
    return NextResponse.json({ error: error instanceof Error ? error.message : "Fehler" }, { status });
  }
}
