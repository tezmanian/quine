import { NextResponse } from "next/server";
import { ServerError, serverFetchStream } from "./server-client";

/**
 * Gemeinsame Antwort der Download-Routen für Artefakte. Artefakte sind Dateien aus dem Klon des Agents (HTML, SVG, Berichte mit
 * Skripten): Sie werden **nie** inline ausgeliefert. Der Inhalt wird als Strom durchgereicht; Header kommen nicht ungeprüft vom
 * Server, sondern aus einer Liste, und die Schutz-Header setzt diese Route immer selbst (attachment, nosniff, sandbox).
 */
export async function artifactDownload(upstreamPath: string, contentType: "application/octet-stream" | "application/zip"): Promise<NextResponse | Response> {
  try {
    const upstream = await serverFetchStream(upstreamPath);
    const headers = new Headers({
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-type": contentType,
      "content-security-policy": "sandbox",
      // Voreinstellung: immer Download; ein Dateiname vom Server wird nur übernommen, wenn er mit `attachment` beginnt
      "content-disposition": "attachment",
    });
    const disposition = upstream.headers.get("content-disposition");
    if (disposition !== null && /^attachment(;|$)/i.test(disposition)) headers.set("content-disposition", disposition);
    const length = upstream.headers.get("content-length");
    if (length !== null && /^\d+$/.test(length)) headers.set("content-length", length);
    return new Response(upstream.body, { status: 200, headers });
  } catch (error) {
    const status = error instanceof ServerError && error.status > 0 ? error.status : 502;
    return NextResponse.json({ error: error instanceof Error ? error.message : "Fehler" }, { status, headers: { "cache-control": "no-store" } });
  }
}
