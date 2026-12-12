import { createHash } from "node:crypto";
import { hasTokenPattern } from "./agents.js";
import { SKILL_NAME } from "./settings.js";

/**
 * Prüfung eines Skill-Baums (Entscheidung 0036, Baustein D). Reine Funktion; gilt für Upload, Git-Quelle und Import. Meldungen
 * nennen Dateipfade, aber nie Inhalte oder Funde.
 */

export const MAX_SKILL_BYTES = 5 * 1024 * 1024;
export const MAX_SKILL_FILES = 200;
const MAX_PATH = 200;
const MAX_SEGMENT = 100;

export interface SkillFile {
  /** Relativer Pfad mit `/` */
  path: string;
  data: Buffer;
  /** Unix-Rechte, falls bekannt */
  mode?: number;
  kind?: "file" | "symlink" | "other";
}

export interface SkillInfo {
  name: string;
  description: string;
  scripts: boolean;
  files: number;
  bytes: number;
}

export interface SkillCheck {
  ok: boolean;
  errors: string[];
  info?: SkillInfo;
}

const CREDENTIAL_NAMES = [/^\.env(\..+)?$/i, /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i, /\.(pem|key|p12|pfx|jks|keystore)$/i, /^credentials(\..*)?$/i, /^\.(npmrc|netrc|pgpass|git-credentials)$/i, /^secrets?\.(json|ya?ml|toml|txt)$/i];
const ENV_SAMPLE = /\.(example|sample|template|dist)$/i;
const SCRIPT_EXT = /\.(sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|ps1)$/i;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/** Meldung zu einem Pfad oder `null` */
export function pathProblem(path: string): string | null {
  if (path === "" || path.length > MAX_PATH) return "Pfad leer oder zu lang";
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return "absoluter Pfad";
  if (path.includes("\\")) return "Rückwärtsschrägstrich im Pfad";
  if (path.includes(":")) return "Doppelpunkt im Pfad";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) return "Steuerzeichen im Pfad";
  for (const seg of path.split("/")) {
    if (seg === "" || seg === "." || seg === "..") return "Pfad mit leerem Teil, . oder ..";
    if (seg.length > MAX_SEGMENT) return "Pfadteil zu lang";
    if (seg === ".git") return "Pfad im Ordner .git";
  }
  return null;
}

const isText = (data: Buffer): boolean => !data.subarray(0, 8000).includes(0);

/** Schlüssel-Wert-Paare aus dem Frontmatter einer SKILL.md */
export function parseFrontmatter(text: string): Record<string, string> | null {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---\s*(\r?\n|$)/.exec(text);
  if (!m) return null;
  const out: Record<string, string> = {};
  for (const line of (m[1] as string).split(/\r?\n/)) {
    const kv = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
    if (kv) out[kv[1] as string] = (kv[2] as string).trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

const show = (p: string): string => JSON.stringify(p.slice(0, 80));

export function validateSkillTree(files: readonly SkillFile[], opts: { expectedName?: string } = {}): SkillCheck {
  const errors: string[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  let count = 0;
  let scripts = false;
  for (const f of files) {
    if (f.kind === "symlink") errors.push(`${show(f.path)}: Symlinks sind nicht erlaubt`);
    else if (f.kind === "other") errors.push(`${show(f.path)}: nur normale Dateien sind erlaubt`);
    const problem = pathProblem(f.path);
    if (problem !== null) {
      errors.push(`${show(f.path)}: ${problem}`);
      continue;
    }
    const key = f.path.toLowerCase();
    if (seen.has(key)) errors.push(`${show(f.path)}: Pfad kommt doppelt vor`);
    seen.add(key);
    count++;
    bytes += f.data.length;
    const base = f.path.slice(f.path.lastIndexOf("/") + 1);
    if (CREDENTIAL_NAMES.some((p) => p.test(base)) && !ENV_SAMPLE.test(base)) errors.push(`${show(f.path)}: Dateiname einer Zugangsdaten-Datei`);
    if (isText(f.data)) {
      const text = f.data.toString("utf8");
      if (hasTokenPattern(text) || PRIVATE_KEY.test(text)) errors.push(`${show(f.path)}: enthält ein Muster, das wie ein Zugangsdatum aussieht`);
      if (text.startsWith("#!")) scripts = true;
    }
    if (((f.mode ?? 0) & 0o111) !== 0 || SCRIPT_EXT.test(base)) scripts = true;
  }
  if (count > MAX_SKILL_FILES) errors.push(`mehr als ${MAX_SKILL_FILES} Dateien`);
  if (bytes > MAX_SKILL_BYTES) errors.push(`größer als ${MAX_SKILL_BYTES} Bytes`);

  const skillMd = files.find((f) => f.path === "SKILL.md" && f.kind !== "symlink");
  let name = "";
  let description = "";
  if (!skillMd) errors.push("SKILL.md fehlt im Wurzelordner");
  else {
    const fm = parseFrontmatter(skillMd.data.toString("utf8"));
    if (!fm) errors.push("SKILL.md hat kein Frontmatter (--- … ---)");
    else {
      name = fm.name ?? "";
      description = fm.description ?? "";
      if (!SKILL_NAME.test(name)) errors.push("SKILL.md: name fehlt oder ist ungültig");
      else if (opts.expectedName !== undefined && name !== opts.expectedName) errors.push(`SKILL.md: name (${name}) passt nicht zum Namen ${opts.expectedName}`);
      if (description.trim() === "") errors.push("SKILL.md: description fehlt");
    }
  }
  if (errors.length > 0) return { ok: false, errors: errors.slice(0, 50) };
  return { ok: true, errors: [], info: { name, description: description.slice(0, 500), scripts, files: count, bytes } };
}

export const fileHash = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
export const isExec = (f: SkillFile): boolean => ((f.mode ?? 0) & 0o111) !== 0;

/** SHA-256 über die kanonische Dateiliste (Pfad, Ausführungsbit, Hash je Datei) */
export function treeHash(files: readonly SkillFile[]): string {
  const h = createHash("sha256");
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    h.update(`${f.path}\0${isExec(f) ? "x" : "-"}\0${fileHash(f.data)}\n`);
  }
  return h.digest("hex");
}

/** Stand = Kurz-Hash (16 Hex) der kanonischen Dateiliste */
export const standOf = (files: readonly SkillFile[]): string => treeHash(files).slice(0, 16);
