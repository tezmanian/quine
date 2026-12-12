import type { NextRequest } from "next/server";
import { artifactDownload } from "@/lib/artifact-download";

export const dynamic = "force-dynamic";

/**
 * Download einer einzelnen Artefakt-Datei (`?path=…`). Immer als Download: attachment, application/octet-stream, nosniff und
 * CSP sandbox – auch für HTML und SVG. Der Pfad wird nur weitergereicht (codiert); geprüft wird er vom Server.
 */
export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await context.params;
  const path = request.nextUrl.searchParams.get("path") ?? "";
  return artifactDownload(`/api/runs/${encodeURIComponent(id)}/artifacts/file?path=${encodeURIComponent(path)}`, "application/octet-stream");
}
