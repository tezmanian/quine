import type { Workspace } from "@quine/plugin-sdk";
import { MODEL } from "./args.js";
import { COLLECTION_REF, SKILLS_REF, SKILL_NAME, parseLsTree } from "./skills.js";

/**
 * Subagent-Definitionen (Entscheidung 0049, Baustein D).
 *
 * Quelle ist nur der Standard-Branch (`SKILLS_REF`, `.claude/agents/<name>.md`) und, falls vorhanden, die Sammlung
 * (`COLLECTION_REF`, Teilbaum `agents/<name>.md`; Annahme, siehe inbox/2026-12-16-subagents-d-offen.md). Nie der Arbeitsbaum
 * (PR-Branch): Dessen Definitionen blendet Baustein A (`agent-defs.ts`) aus. Das Frontmatter wird nach einer Allowlist gesäubert
 * (fail closed): erhalten bleiben `name`, `description`, `model` und der Prompt-Rumpf; `tools`, `disallowedTools`, `permissionMode`,
 * `mcpServers`, `hooks`, `skills` und alles Unbekannte werden gestrichen. Das Ergebnis geht als JSON an `--agents` – ohne `tools`,
 * damit Subagents höchstens die Rechte des Hauptlaufs erben. Das Werkzeug (`Agent`, Alias `Task`) bleibt bis Baustein E gesperrt.
 */

export const AGENTS_DIR = ".claude/agents";
export const COLLECTION_AGENTS_DIR = "agents";
/** Namen der eingebauten Subagents; Definitionen mit diesen Namen werden nicht übernommen */
export const BUILTIN_SUBAGENTS = ["Explore", "Plan", "general-purpose", "statusline-setup"] as const;

export const SUBAGENT_LIMITS = {
  maxAgents: 50,
  maxFileBytes: 64 * 1024,
  maxTotalBytes: 512 * 1024,
  /** Länge des erzeugten `--agents`-JSON über beide Quellen; ein argv-Element darf unter Linux höchstens 128 KiB haben (MAX_ARG_STRLEN) */
  maxJsonBytes: 96 * 1024,
} as const;

/** Felder, die erhalten bleiben (Allowlist) */
const KEEP = ["name", "description", "model"] as const;

export interface SubagentDef {
  name: string;
  description: string;
  prompt: string;
  model?: string;
}

export interface ParsedFrontmatter {
  fields: Map<string, string>;
  body: string;
}

/** Frontmatter (`---`-Block am Dateianfang) in Felder und Rumpf zerlegen. Wirft bei allem, was nicht eindeutig lesbar ist. */
export function parseFrontmatter(text: string): ParsedFrontmatter {
  const lines = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
  if (lines[0]?.trimEnd() !== "---") throw new Error("kein Frontmatter");
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === "---");
  if (end < 0) throw new Error("Frontmatter nicht abgeschlossen");
  const fields = new Map<string, string>();
  let i = 1;
  while (i < end) {
    const line = lines[i]!;
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      i++;
      continue;
    }
    const m = /^([A-Za-z][A-Za-z0-9_-]*)[ \t]*:(?:[ \t]+(.*))?$/.exec(line);
    if (!m) throw new Error(`Zeile ${i + 1} nicht lesbar`);
    const key = m[1]!;
    if (fields.has(key)) throw new Error(`Feld ${key} doppelt`);
    const raw = (m[2] ?? "").trim();
    i++;
    // Folgezeilen (eingerückt oder Block-Listen `- x`) gehören zum Feld
    const rest: string[] = [];
    while (i < end && (/^[ \t]/.test(lines[i]!) || lines[i]!.trim() === "" || /^-([ \t]|$)/.test(lines[i]!))) rest.push(lines[i++]!);
    while (rest.length > 0 && rest[rest.length - 1]!.trim() === "") rest.pop();
    const block = /^([|>])[+-]?$/.exec(raw);
    if (block) {
      const parts = rest.map((l) => l.trim());
      fields.set(key, block[1] === "|" ? parts.join("\n") : parts.join(" ").replace(/\s+/g, " ").trim());
    } else if (rest.length > 0) {
      fields.set(key, `\u0000${[raw, ...rest].join("\n")}`); // Liste/Objekt/mehrzeilig: nur als „vorhanden“ vermerkt
    } else {
      fields.set(key, unquote(raw));
    }
  }
  return { fields, body: lines.slice(end + 1).join("\n").trim() };
}

function unquote(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      throw new Error("Anführungszeichen nicht lesbar");
    }
  }
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replace(/''/g, "'");
  if (/^["']/.test(raw)) throw new Error("Anführungszeichen nicht abgeschlossen");
  return raw.replace(/\s+#.*$/, "");
}

/** Säubern: nur die Allowlist bleibt. `notes` bekommt je gestrichenes Feld einen Hinweis; `undefined` = Definition unbrauchbar. */
export function sanitizeDefinition(fileName: string, text: string, notes: string[]): SubagentDef | undefined {
  let parsed: ParsedFrontmatter;
  try {
    parsed = parseFrontmatter(text);
  } catch (e) {
    notes.push(`Definition ${fileName} übersprungen: ${(e as Error).message}`);
    return undefined;
  }
  const { fields, body } = parsed;
  const get = (k: string): string | undefined => {
    const v = fields.get(k);
    return v === undefined || v.startsWith("\u0000") ? undefined : v;
  };
  const name = get("name") ?? fileName.replace(/\.md$/, "");
  if (!SKILL_NAME.test(name)) {
    notes.push(`Definition ${fileName} übersprungen: Name ungültig`);
    return undefined;
  }
  if ((BUILTIN_SUBAGENTS as readonly string[]).includes(name)) {
    notes.push(`Definition ${name} übersprungen: Name eines eingebauten Subagents`);
    return undefined;
  }
  for (const key of fields.keys()) if (!(KEEP as readonly string[]).includes(key)) notes.push(`Feld ${key} in Definition ${name} gestrichen`);
  const description = get("description");
  if (description === undefined || description === "" || body === "") {
    notes.push(`Definition ${name} übersprungen: description oder Prompt fehlt`);
    return undefined;
  }
  const def: SubagentDef = { name, description, prompt: body };
  const model = get("model");
  if (fields.has("model")) {
    if (model !== undefined && MODEL.test(model)) def.model = model;
    else notes.push(`Feld model in Definition ${name} gestrichen`);
  }
  return def;
}

/** `--agents`-JSON: `{ <name>: { description, prompt, model? } }`, nie mit `tools`; `undefined`, wenn nichts übrig ist */
export function buildSubagentsJson(defs: readonly SubagentDef[]): string | undefined {
  if (defs.length === 0) return undefined;
  const out: Record<string, { description: string; prompt: string; model?: string }> = {};
  for (const d of defs) out[d.name] = { description: d.description, prompt: d.prompt, ...(d.model === undefined ? {} : { model: d.model }) };
  return JSON.stringify(out);
}

/** Definitionen in Namensreihenfolge behalten, solange das erzeugte JSON in die Grenze passt; der Rest wird mit Hinweis ausgelassen */
export function limitJson(defs: readonly SubagentDef[], notes: string[]): SubagentDef[] {
  const kept: SubagentDef[] = [];
  for (const d of defs) {
    const json = buildSubagentsJson([...kept, d]);
    if (json !== undefined && Buffer.byteLength(json, "utf8") > SUBAGENT_LIMITS.maxJsonBytes) {
      notes.push(`Definition ${d.name} übersprungen: --agents-JSON würde ${SUBAGENT_LIMITS.maxJsonBytes} Bytes überschreiten`);
      continue;
    }
    kept.push(d);
  }
  return kept;
}

export interface PreparedSubagents {
  /** `--agents`-JSON; `undefined` = keine Definitionen */
  json: string | undefined;
  names: string[];
  notes: string[];
}

const GIT = (ws: Workspace): string[] => ["git", "-c", `safe.directory=${ws.path}`, "-C", ws.path, "--literal-pathspecs"];

async function readSource(ws: Workspace, ref: string, dir: string, notes: string[], label: string): Promise<Map<string, SubagentDef>> {
  const found = new Map<string, SubagentDef>();
  const tree = await ws.exec([...GIT(ws), "ls-tree", "-r", "-z", "-l", ref, "--", dir], { timeoutMs: 60_000 });
  if (tree.code !== 0) return found;
  let total = 0;
  const entries = parseLsTree(tree.stdout).filter((e) => e.path.startsWith(`${dir}/`));
  for (const e of entries.sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const file = e.path.slice(dir.length + 1);
    if (file.includes("/") || !file.endsWith(".md") || !SKILL_NAME.test(file.slice(0, -3))) continue;
    if (found.size >= SUBAGENT_LIMITS.maxAgents) {
      notes.push(`${label}: Obergrenze von ${SUBAGENT_LIMITS.maxAgents} Definitionen erreicht`);
      break;
    }
    if (e.size > SUBAGENT_LIMITS.maxFileBytes || total + e.size > SUBAGENT_LIMITS.maxTotalBytes) {
      notes.push(`Definition ${file} übersprungen: zu groß`);
      continue;
    }
    const shown = await ws.exec([...GIT(ws), "show", `${ref}:${e.path}`], { timeoutMs: 60_000 });
    if (shown.code !== 0) {
      notes.push(`Definition ${file} übersprungen: nicht lesbar`);
      continue;
    }
    total += e.size;
    const def = sanitizeDefinition(file, shown.stdout, notes);
    if (def) found.set(def.name, def);
  }
  return found;
}

/** Liest und säubert die Definitionen. Fehler beim Lesen ⇒ keine Definitionen (fail closed). */
export async function prepareSubagents(ws: Workspace): Promise<PreparedSubagents> {
  const notes: string[] = [];
  try {
    const repo = await readSource(ws, SKILLS_REF, AGENTS_DIR, notes, "Standard-Branch");
    const collection = await readSource(ws, COLLECTION_REF, COLLECTION_AGENTS_DIR, notes, "Sammlung");
    // Bei gleichem Namen gilt die Sammlung (wie bei Skills)
    const all = new Map([...repo, ...collection]);
    const defs = limitJson([...all.values()].sort((a, b) => (a.name < b.name ? -1 : 1)), notes);
    return { json: buildSubagentsJson(defs), names: defs.map((d) => d.name), notes };
  } catch (e) {
    return { json: undefined, names: [], notes: [...notes, `keine Definitionen: ${(e as Error).message}`] };
  }
}
