import type { NextRequest } from "next/server";
import { artifactDownload } from "@/lib/artifact-download";

export const dynamic = "force-dynamic";

/** Alle Artefakte eines Laufs als ZIP (Strom, nie inline). */
export async function GET(_request: NextRequest, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await context.params;
  return artifactDownload(`/api/runs/${encodeURIComponent(id)}/artifacts.zip`, "application/zip");
}
