import { NextResponse } from "next/server";
import { issueTicket } from "@/lib/api";
import { publicWsUrl, ServerError } from "@/lib/server-client";

export const dynamic = "force-dynamic";

/**
 * Der Browser bekommt hier nur ein einmaliges WebSocket-Ticket (60 s) und die Adresse des WebSockets, nie das UI-Token
 * (Entscheidung 0013, Punkt 1). Mit dem Ticket verbindet er sich direkt mit dem Server.
 */
export async function POST(): Promise<NextResponse> {
  try {
    const { ticket, expiresAt } = await issueTicket();
    return NextResponse.json({ ticket, expiresAt, wsUrl: publicWsUrl() }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const status = error instanceof ServerError && error.status > 0 ? error.status : 502;
    return NextResponse.json({ error: error instanceof Error ? error.message : "Fehler" }, { status });
  }
}
