import { createApp } from "../src/app.js";
import type { ImportPreview, ImportReport } from "../src/transfer/import.js";
import type { Harness } from "./helpers.js";

export interface Reply<T> {
  status: number;
  json: T;
}
export type Err = { error: { code: string; message: string; details?: unknown } };

/** Header des Aufrufers (UI-Token, falls gesetzt; optional eine Sitzung). */
function headers(h: Harness, session?: string): Record<string, string> {
  const token = h.quine.config.uiToken;
  return { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(session ? { "x-quine-session": session } : {}) };
}

/** Export per API (Buffer der gepackten Datei). */
export async function exportAll(h: Harness, body: unknown, session?: string): Promise<Buffer> {
  const res = await createApp(h.quine).request("/api/export", { method: "POST", headers: { ...headers(h, session), "content-type": "application/json" }, body: JSON.stringify(body) });
  if (res.status !== 200) throw new Error(`Export: ${res.status} ${await res.text()}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function upload<T = ImportPreview>(h: Harness, data: Buffer | string, session?: string, extra: Record<string, string> = {}): Promise<Reply<T>> {
  const res = await createApp(h.quine).request("/api/import/preview", {
    method: "POST",
    headers: { ...headers(h, session), "content-type": "application/gzip", ...extra },
    body: typeof data === "string" ? data : new Uint8Array(data),
  });
  return { status: res.status, json: (await res.json()) as T };
}

export async function runImport(h: Harness, importId: string, decisions: unknown, session?: string): Promise<Reply<ImportReport & Err>> {
  const res = await createApp(h.quine).request("/api/import", {
    method: "POST",
    headers: { ...headers(h, session), "content-type": "application/json" },
    body: JSON.stringify({ importId, decisions }),
  });
  return { status: res.status, json: (await res.json()) as ImportReport & Err };
}

