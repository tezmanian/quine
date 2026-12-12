/**
 * Skill-Sammlung (Entscheidung 0036, Baustein D): Typen der Server-Antworten und reine Logik der Oberfläche. Der Server prüft alles
 * noch einmal; hier steht nur, was die Oberfläche vorab melden oder darstellen kann.
 */

export type SkillSource = "upload" | "git" | "import";

export interface SkillGitInfo {
  url: string;
  commit: string;
  ref?: string;
  subdir?: string;
}

export interface SkillSummary {
  name: string;
  description: string;
  source: SkillSource;
  stand: string;
  git?: SkillGitInfo;
  scripts: boolean;
  files: number;
  bytes: number;
  addedBy: string;
  addedAt: string;
  /** Zahl der gespeicherten Stände */
  stands: number;
}

export interface SkillStandInfo {
  stand: string;
  addedAt: string;
  addedBy: string;
  source: SkillSource;
  git?: SkillGitInfo;
  description: string;
  scripts: boolean;
  files: number;
  bytes: number;
}


export interface SkillDetailView extends Omit<SkillSummary, "stands"> {
  current: string;
  stands: SkillStandInfo[];
  /** Agenten-Profile, die den Skill nennen (`global/<rolle>` oder `<projekt>/<agent>`) */
  usedBy: string[];
}

export interface SkillFilesView {
  name: string;
  stand: string;
  files: { path: string; size: number; exec: boolean }[];
  skillMd: string;
}

export interface SkillDiff {
  added: string[];
  changed: string[];
  removed: string[];
  newScripts: string[];
  text: { path: string; lines: string[] }[];
  truncated: boolean;
}

export interface SkillPreview {
  upToDate: boolean;
  name: string;
  currentCommit?: string;
  commit: string;
  stand: string;
  check: { ok: boolean; errors: string[]; info?: { scripts: boolean; files: number; bytes: number } };
  diff: SkillDiff;
  token?: string;
}

/** Größe des Uploads (gepackt), wie im Server */
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const shortCommit = (commit: string | undefined): string => (commit ?? "").slice(0, 8);

export type UploadProblem = "missing" | "notZip" | "tooLarge";
/** Vorabprüfung der Upload-Datei (Endung `.zip`, Größe); der Server prüft den Inhalt */
export function uploadProblem(file: { name: string; size: number } | undefined): UploadProblem | undefined {
  if (!file || file.size === 0) return "missing";
  if (!/\.zip$/i.test(file.name)) return "notZip";
  if (file.size > MAX_UPLOAD_BYTES) return "tooLarge";
  return undefined;
}

export type GitFormProblem = "url" | "ref" | "subdir";
export interface GitFormInput {
  url: string;
  ref: string;
  subdir: string;
}
/** Vorabprüfung des Git-Formulars: nur `https://`, keine Zugangsdaten in der URL, einfacher Ref und Unterordner */
export function gitFormProblem(input: GitFormInput): GitFormProblem | undefined {
  const url = input.url.trim();
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") return "url";
  } catch {
    return "url";
  }
  const ref = input.ref.trim();
  if (ref !== "" && (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(ref) || ref.includes(".."))) return "ref";
  const sub = input.subdir.trim();
  if (sub !== "" && (sub.startsWith("/") || sub.split("/").some((s) => s === ".." || s === "." || /[\\:\u0000-\u001f]/.test(s)))) return "subdir";
  return undefined;
}

/** Klasse einer Zeile der Diff-Ansicht (`+`, `-`) */
export function diffLineKind(line: string): "add" | "del" | "ctx" {
  return line.startsWith("+ ") ? "add" : line.startsWith("- ") ? "del" : "ctx";
}

/** Gibt es etwas, das vor dem Übernehmen besonders auffallen soll (neue Skripte)? */
export const needsScriptWarning = (preview: Pick<SkillPreview, "diff">, currentScripts: boolean): boolean => preview.diff.newScripts.length > 0 || (!currentScripts && preview.diff.added.length + preview.diff.changed.length > 0 && preview.diff.newScripts.length > 0);

/** Darf übernommen werden? Nur mit bestandener Prüfung, Token und ausdrücklicher Bestätigung (bei neuen Skripten zusätzlich eigene) */
export function canApply(preview: SkillPreview | undefined, confirmed: boolean, scriptsConfirmed: boolean): boolean {
  if (!preview || !preview.check.ok || preview.upToDate || preview.token === undefined) return false;
  if (!confirmed) return false;
  return preview.diff.newScripts.length === 0 || scriptsConfirmed;
}
