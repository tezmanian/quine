import { NextResponse, type NextRequest } from "next/server";
import { ServerError, serverFetchStream } from "@/lib/server-client";

export const dynamic = "force-dynamic";

/** Download der Datei eines Nachweises (nur als Anhang, nie inline). Das UI-Token bleibt hier; der Inhalt wird durchgereicht. */
export async function GET(_request: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse | Response> {
  const { id } = await context.params;
  try {
    const upstream = await serverFetchStream(`/api/evidence/${encodeURIComponent(id)}/file`);
    const headers = new Headers({ "cache-control": "no-store", "x-content-type-options": "nosniff", "content-type": "application/octet-stream", "content-security-policy": "sandbox" });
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
