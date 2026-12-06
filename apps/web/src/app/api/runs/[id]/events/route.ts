import { NextResponse, type NextRequest } from "next/server";
import { getRunHistory } from "@/lib/api";
import { ServerError } from "@/lib/server-client";

export const dynamic = "force-dynamic";

/** Verlauf der Ereignisse eines Laufs für das Live-Log (der Browser spricht nie selbst mit dem Server). */
export async function GET(_request: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const { id } = await context.params;
  try {
    return NextResponse.json(await getRunHistory(id), { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const status = error instanceof ServerError && error.status > 0 ? error.status : 502;
    return NextResponse.json({ error: error instanceof Error ? error.message : "Fehler" }, { status });
  }
}
