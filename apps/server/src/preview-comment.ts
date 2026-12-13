import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Id, Logger, Project, Run, Task } from "@quine/plugin-sdk";
import type { ArtifactStore } from "./artifact-store.js";
import type { PullRequestRef, ScmRegistry } from "./pull-requests.js";
import { SECRET_NAME_PATTERN, type SecretsVault } from "./secrets-vault.js";

/** Nur Tresor-Einträge mit diesem Präfix (Projekt-Scope) dürfen als Test-Konto der Vorschau dienen. */
export const PREVIEW_SECRET_PREFIX = "PREVIEW_";

export function isPreviewSecretName(name: string): boolean {
  return SECRET_NAME_PATTERN.test(name) && name.startsWith(PREVIEW_SECRET_PREFIX);
}
import { neutralize, withMarker } from "./ticket-comment.js";

/**
 * Vorschau je PR, Seite des Servers: Die Bilder liegen im Satz der Artefakte des build-Laufs (`preview/…`, Aufbewahrung wie dort).
 * Dieses Modul (1) hängt nach dem Abschluss eines build-Laufs einen Kommentar an den Pull Request (Links auf die Quine-Seite der
 * Aufgabe, Liste der Routen; das SCM-Interface kennt nur Text, keinen Bild-Upload), (2) sagt dem Review-Agent, welche Bilder es gibt,
 * und gibt sie ab, wenn das Agent-Plugin Bilder kann (`capabilities.images`), (3) gibt das Test-Konto aus dem Tresor an den Worker.
 */

/** Höchstsumme der Bilder, die an den Reviewer gehen (Bytes) */
export const MAX_REVIEW_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_REVIEW_IMAGES = 24;
const MAX_ROUTES_IN_COMMENT = 12;

export interface PreviewManifestLike {
  status?: string;
  baseline?: string;
  routes?: { route?: string; shots?: { viewport?: string; state?: string; after?: string; before?: string }[] }[];
  notices?: string[];
}

/** Zusammenfassung für Claim und Reviewer */
export interface ReviewPreviewInfo {
  routes: string[];
  /** Zahl der Nachher-Bilder */
  images: number;
  /** Das Agent-Plugin des Reviewers kann Bilder lesen und es gibt welche */
  imagesAllowed: boolean;
}

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");

/** Routen aus dem Manifest (nur Texte, begrenzt; das Manifest stammt vom Worker, der Inhalt vom Agent) */
export function routesOf(manifest: unknown): string[] {
  const m = (typeof manifest === "object" && manifest !== null ? manifest : {}) as PreviewManifestLike;
  const out: string[] = [];
  for (const r of Array.isArray(m.routes) ? m.routes : []) {
    const route = str(r?.route, 200);
    if (/^\/[A-Za-z0-9._~\-/%=&?+]*$/.test(route) && !route.includes("..") && !route.startsWith("//") && !out.includes(route)) out.push(route);
  }
  return out.slice(0, 30);
}

export interface CommentInput {
  task: Pick<Task, "id" | "title">;
  runId: Id;
  manifest: unknown;
  webPublicUrl: string;
}

/** Text des PR-Kommentars (Deutsch, Menschen lesen ihn); alles aus dem Manifest ist entschärft. Ohne Marker. */
export function previewCommentText(input: CommentInput): string {
  const m = (typeof input.manifest === "object" && input.manifest !== null ? input.manifest : {}) as PreviewManifestLike;
  const url = `${input.webPublicUrl.replace(/\/+$/, "")}/tasks/${encodeURIComponent(input.task.id)}`;
  const routes = routesOf(input.manifest);
  const shots = (Array.isArray(m.routes) ? m.routes : []).flatMap((r) => (Array.isArray(r?.shots) ? r.shots : []));
  const ok = shots.filter((s) => s?.state === "ok").length;
  const lines = [`## Vorschau der Änderungen`, ""];
  lines.push(ok === 0 ? "Es konnten keine Bilder der betroffenen Seiten erstellt werden." : `Quine hat den gebauten Stand kurz gestartet und ${ok} ${ok === 1 ? "Bild" : "Bilder"} der betroffenen Seiten gemacht (Desktop und schmale Breite${m.baseline === "ok" ? ", vorher/nachher gegen main" : ""}).`);
  lines.push("", `Galerie in der Web-UI: ${url}`);
  if (routes.length > 0) {
    lines.push("", "Seiten:");
    for (const route of routes.slice(0, MAX_ROUTES_IN_COMMENT)) lines.push(`- \`${route}\``);
    if (routes.length > MAX_ROUTES_IN_COMMENT) lines.push(`- … und ${routes.length - MAX_ROUTES_IN_COMMENT} weitere`);
  }
  const notices = (Array.isArray(m.notices) ? m.notices : []).slice(0, 5).map((n) => str(n, 200)).filter((n) => n !== "");
  if (notices.length > 0) lines.push("", "Hinweise:", ...notices.map((n) => `- ${neutralize(n).replaceAll("\n", " ")}`));
  lines.push("", "_Die Bilder liegen bei Quine, nicht im Pull Request. Sie können Inhalte der App zeigen, die Quine nicht kennt._");
  return neutralize(lines.join("\n"));
}

export interface PreviewReportsDeps {
  /** Läufe der Aufgabe (neueste zuletzt oder beliebig; es wird nach ID sortiert) */
  listRuns: (taskId: Id) => Promise<Run[]>;
  artifacts: Pick<ArtifactStore, "preview" | "previewImage">;
  scm: Pick<ScmRegistry, "get">;
  webPublicUrl: string;
  dataDir: string;
  vault?: Pick<SecretsVault, "resolve">;
  /** `preview.loginSecret` des Projekts */
  loginSecretName: (projectId: Id) => string;
  /** Kann das Agent-Plugin Bilder? */
  agentCanSeeImages: (plugin: string) => boolean;
  log: Logger;
}

type Latest = { runId: Id; manifest: unknown; files: { path: string; bytes: number }[] };

export class PreviewReports {
  private state: Record<string, string> | undefined;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: PreviewReportsDeps) {}

  /** Vorschau des jüngsten build-Laufs der Aufgabe, der eine hat */
  async latest(taskId: Id): Promise<Latest | undefined> {
    const runs = (await this.deps.listRuns(taskId)).filter((r) => r.phase === "build").sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    for (const run of runs) {
      const preview = await this.deps.artifacts.preview(run.id).catch(() => null);
      if (preview) return { runId: run.id, manifest: preview.manifest, files: preview.files };
    }
    return undefined;
  }

  /** Für den Claim eines review-Jobs; `undefined`, wenn es keine Vorschau gibt */
  async reviewInfo(taskId: Id, agentPlugin: string): Promise<ReviewPreviewInfo | undefined> {
    const latest = await this.latest(taskId);
    if (!latest) return undefined;
    const images = latest.files.filter((f) => f.path.startsWith("preview/after/")).length;
    return { routes: routesOf(latest.manifest), images, imagesAllowed: images > 0 && this.deps.agentCanSeeImages(agentPlugin) };
  }

  /** Nachher-Bilder für den Reviewer (Base64), begrenzt in Zahl und Größe */
  async reviewImages(taskId: Id): Promise<{ routes: string[]; files: { path: string; base64: string }[] }> {
    const latest = await this.latest(taskId);
    if (!latest) return { routes: [], files: [] };
    const files: { path: string; base64: string }[] = [];
    let total = 0;
    for (const f of latest.files.filter((x) => x.path.startsWith("preview/after/")).slice(0, MAX_REVIEW_IMAGES)) {
      if (total + f.bytes > MAX_REVIEW_IMAGE_BYTES) break;
      const data = await this.deps.artifacts.previewImage(latest.runId, f.path).catch(() => null);
      if (!data) continue;
      total += data.length;
      files.push({ path: f.path, base64: data.toString("base64") });
    }
    return { routes: routesOf(latest.manifest), files };
  }

  /** Wert des Test-Kontos (`Benutzer:Passwort`) aus dem Tresor oder `undefined`; Fehler ohne Werte */
  async login(projectId: Id): Promise<string | undefined> {
    const name = this.deps.loginSecretName(projectId);
    if (!isPreviewSecretName(name) || !this.deps.vault) return undefined;
    const got = await this.deps.vault.resolve(projectId, [name]).catch(() => undefined);
    const value = got?.[name];
    return value !== undefined && value !== "" ? value : undefined;
  }

  private async load(): Promise<Record<string, string>> {
    if (this.state) return this.state;
    try {
      const parsed: unknown = JSON.parse(await readFile(join(this.deps.dataDir, "preview-comments.json"), "utf8"));
      this.state = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
    } catch {
      this.state = {};
    }
    return this.state;
  }

  /**
   * Kommentar am PR: höchstens einer je build-Lauf (gemerkt je Aufgabe). Das SCM-Interface kann Kommentare nicht ändern; deshalb
   * gibt es bei einem neuen Lauf (neuer Kopf-Commit) einen neuen Kommentar. Scheitert etwas, wird nur geloggt.
   */
  async comment(task: Task, project: Project, runId: Id, pr: PullRequestRef): Promise<void> {
    try {
      const preview = await this.deps.artifacts.preview(runId);
      if (!preview) return;
      const entry = this.deps.scm.get(project.scmPlugin);
      if (!entry) return;
      const run = this.chain.then(async () => {
        const state = await this.load();
        if (state[task.id] === runId) return;
        const body = withMarker(previewCommentText({ task, runId, manifest: preview.manifest, webPublicUrl: this.deps.webPublicUrl }), "preview", task.id);
        await entry.scm.comment(project.repoUrl, pr.number, body);
        state[task.id] = runId;
        await this.save(state);
      });
      this.chain = run.catch(() => undefined);
      await run;
    } catch (error) {
      this.deps.log.warn("Vorschau: Kommentar am Pull Request fehlgeschlagen", { taskId: task.id, message: error instanceof Error ? error.message.split("\n")[0] : String(error) });
    }
  }

  private async save(state: Record<string, string>): Promise<void> {
    await mkdir(this.deps.dataDir, { recursive: true });
    const file = join(this.deps.dataDir, "preview-comments.json");
    const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
    await rename(tmp, file);
  }
}
