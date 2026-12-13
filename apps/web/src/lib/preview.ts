/** Hilfen und Typen für die Vorschau-Galerie (Vorschau je PR). Alles rein, damit es ohne Browser testbar ist. */

export interface PreviewShot {
  viewport: string;
  width: number;
  state: "ok" | "failed";
  after?: string;
  before?: string;
  note?: string;
}

export interface PreviewManifest {
  version?: number;
  status?: "ok" | "partial" | "failed";
  baseline?: "off" | "ok" | "unavailable";
  routes?: { route: string; shots: PreviewShot[] }[];
  notices?: string[];
}

export interface PreviewData {
  manifest: PreviewManifest;
  files: { path: string; bytes: number }[];
}

/** Pfad eines Bildes im Satz: nur `preview/(after|before)/<name>.png`, sonst ist es kein Bild der Galerie */
export const isPreviewImagePath = (path: unknown): path is string => typeof path === "string" && /^preview\/(after|before)\/[A-Za-z0-9._-]{1,120}\.png$/.test(path);

/** Link auf ein Bild; der Pfad steht im Query, nie im Routenpfad */
export function previewImageHref(runId: string, path: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/preview/image?path=${encodeURIComponent(path)}`;
}

/** Routen mit Bildern oder Fehlern; Fremdes im Manifest (kein Array, falsche Typen) wird übergangen */
export function routesOf(manifest: PreviewManifest | undefined, files: readonly { path: string }[]): { route: string; shots: PreviewShot[] }[] {
  const have = new Set(files.map((f) => f.path));
  const out: { route: string; shots: PreviewShot[] }[] = [];
  for (const r of Array.isArray(manifest?.routes) ? manifest.routes : []) {
    if (typeof r?.route !== "string" || !r.route.startsWith("/")) continue;
    const shots: PreviewShot[] = [];
    for (const s of Array.isArray(r.shots) ? r.shots : []) {
      if (s === null || typeof s !== "object") continue;
      const after = isPreviewImagePath(s.after) && have.has(s.after) ? s.after : undefined;
      const before = isPreviewImagePath(s.before) && have.has(s.before) ? s.before : undefined;
      shots.push({
        viewport: s.viewport === "narrow" ? "narrow" : "desktop",
        width: typeof s.width === "number" ? s.width : 0,
        state: s.state === "ok" && after !== undefined ? "ok" : "failed",
        ...(after === undefined ? {} : { after }),
        ...(before === undefined ? {} : { before }),
        ...(typeof s.note === "string" ? { note: s.note.slice(0, 200) } : {}),
      });
    }
    out.push({ route: r.route.slice(0, 200), shots });
  }
  return out;
}
