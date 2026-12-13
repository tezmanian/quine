import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Logger } from "@quine/plugin-sdk";
import { hasTokenPattern } from "./agents.js";
import { nonPublicReason } from "./mcp-network.js";
import { GLOBAL_SCOPE, type SecretsVault } from "./secrets-vault.js";

/**
 * Ziele für Benachrichtigungen je Projekt: `<dataDir>/projects/<id>/notifications.json`, globale Vorlagen in
 * `<dataDir>/notification-templates.json`. Wie bei den MCP-Servern (`mcp-servers.ts`) schreibt nur der Server (atomar, serialisiert).
 * Die Dateien enthalten nie Geheimnisse, nur Verweise `secret:<name>` auf den Tresor (Entscheidung 0037); die Werte werden erst beim Senden aufgelöst.
 */

export const NOTIFICATION_ID_PATTERN = /^[a-z0-9-]{1,40}$/;
export const MAX_TARGETS_PER_PROJECT = 10;
export const MAX_TEMPLATES = 20;
export const MAX_RECIPIENTS = 5;

/** Ereignisse, die sich abonnieren lassen */
export const NOTIFICATION_EVENTS = ["plan-awaiting", "question-open", "run-failed", "pr-ready", "merged", "limit-reached", "worker-offline"] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];
/** „Braucht dich“: Ereignisse, die ein Mensch bearbeiten muss */
export const URGENT_EVENTS: readonly NotificationEvent[] = ["plan-awaiting", "question-open", "pr-ready"];

const SECRET_REF = /^secret:([A-Za-z0-9_.-]{1,60})$/;
const TOPIC = /^[A-Za-z0-9_-]{1,64}$/;
const EMAIL = /^[^\s@<>",;]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,}$/;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Name des Geheimnisses, wenn der Wert ein Verweis `secret:<name>` ist */
export function secretNameOf(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return SECRET_REF.exec(value)?.[1];
}

export const quietSchema = z
  .object({
    from: z.string().regex(CLOCK, "from: HH:MM"),
    to: z.string().regex(CLOCK, "to: HH:MM"),
    /** IANA-Zeitzone, z. B. Europe/Berlin */
    tz: z.string().min(1).max(60),
    /** „Braucht dich“-Ereignisse gehen auch in der Ruhezeit sofort raus */
    urgent: z.boolean().default(false),
  })
  .strict();
export type Quiet = z.infer<typeof quietSchema>;

export const notificationTargetSchema = z
  .object({
    id: z.string().regex(NOTIFICATION_ID_PATTERN, "id: 1 bis 40 Zeichen aus a-z, 0-9 und -"),
    name: z.string().trim().min(1).max(80),
    kind: z.enum(["webhook", "ntfy", "email"]),
    /** webhook: `secret:<name>` (die Adresse ist ein Zugangsdatum); ntfy: Server (Standard https://ntfy.sh) oder `secret:<name>` */
    url: z.string().max(500).optional(),
    /** ntfy: Thema oder `secret:<name>` */
    topic: z.string().max(100).optional(),
    /** `secret:<name>`: ntfy als Bearer-Token, webhook als Authorization-Kopfzeile */
    token: z.string().max(100).optional(),
    /** email: Empfänger; der Absender und der SMTP-Zugang kommen aus der Umgebung */
    to: z.array(z.string().max(254)).max(MAX_RECIPIENTS).optional(),
    events: z.array(z.enum(NOTIFICATION_EVENTS)).max(NOTIFICATION_EVENTS.length).default([]),
    enabled: z.boolean().default(true),
    /** Ein Admin hat das Ziel (localhost, privates Netz) ausdrücklich als intern markiert */
    internal: z.boolean().default(false),
    quiet: quietSchema.optional(),
  })
  .strict();
export type NotificationTarget = z.infer<typeof notificationTargetSchema>;

export interface TargetContext {
  secretNames: ReadonlySet<string>;
  quineHosts: readonly string[];
  /** Verweise müssen existieren (bei aktiven Zielen) */
  requireSecrets: boolean;
}

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Alle Probleme eines Ziels (leer = in Ordnung); die Meldungen enthalten nie Werte */
export function validateTarget(t: NotificationTarget, ctx: TargetContext): string[] {
  const problems: string[] = [];
  const ref = (label: string, value: string | undefined, required: boolean): void => {
    if (value === undefined || value === "") {
      if (required) problems.push(`${label}: erforderlich`);
      return;
    }
    const name = secretNameOf(value);
    if (name === undefined) {
      problems.push(`${label}: nur ein Verweis secret:<name> (Name aus A-Z, a-z, 0-9, _, ., -); Zugangsdaten gehören in den Tresor`);
      return;
    }
    if (ctx.requireSecrets && !ctx.secretNames.has(name)) problems.push(`${label}: unbekanntes Geheimnis ${name}`);
  };
  for (const [label, value] of [["url", t.url], ["topic", t.topic], ["token", t.token], ["name", t.name]] as const) {
    if (value !== undefined && secretNameOf(value) === undefined && hasTokenPattern(value)) problems.push(`${label}: enthält ein Muster, das wie ein Zugangsdatum aussieht (stattdessen secret:<name> verwenden)`);
  }
  if (t.kind === "webhook") {
    ref("url", t.url, true);
    ref("token", t.token, false);
    for (const f of ["topic", "to"] as const) if (t[f] !== undefined) problems.push(`${f}: nur bei kind=ntfy bzw. email`);
  } else if (t.kind === "ntfy") {
    if (t.url !== undefined && t.url !== "") {
      if (secretNameOf(t.url) !== undefined) ref("url", t.url, true);
      else problems.push(...validatePlainUrl(t, ctx));
    }
    if (t.topic === undefined || t.topic === "") problems.push("topic: erforderlich");
    else if (secretNameOf(t.topic) !== undefined) ref("topic", t.topic, true);
    else if (!TOPIC.test(t.topic)) problems.push("topic: 1 bis 64 Zeichen aus A-Z, a-z, 0-9, _ und - (oder secret:<name>)");
    ref("token", t.token, false);
    if (t.to !== undefined) problems.push("to: nur bei kind=email");
  } else {
    if (t.to === undefined || t.to.length === 0) problems.push("to: mindestens ein Empfänger");
    for (const a of t.to ?? []) if (!EMAIL.test(a)) problems.push("to: ungültige E-Mail-Adresse");
    for (const f of ["url", "topic", "token"] as const) if (t[f] !== undefined) problems.push(`${f}: nur bei kind=webhook bzw. ntfy`);
  }
  if (t.quiet !== undefined && !validTimeZone(t.quiet.tz)) problems.push("quiet.tz: unbekannte Zeitzone");
  if (new Set(t.events).size !== t.events.length) problems.push("events: doppelte Einträge");
  return problems;
}

function validatePlainUrl(t: NotificationTarget, ctx: TargetContext): string[] {
  let url: URL;
  try {
    url = new URL(t.url as string);
  } catch {
    return ["url: ungültige Adresse"];
  }
  const problems: string[] = [];
  if (url.protocol !== "https:" && !(url.protocol === "http:" && t.internal)) problems.push("url: nur https (http nur bei als intern markierten Zielen)");
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") problems.push("url: keine Zugangsdaten, Parameter oder Anker in der Adresse (Token als secret:<name>)");
  const reason = nonPublicReason(url.hostname, ctx.quineHosts);
  if (reason !== undefined && !t.internal) problems.push(`url: ${reason}: nur erlaubt, wenn ein Admin das Ziel als intern markiert`);
  return problems;
}

const fileSchema = z.object({ version: z.literal(1).default(1), targets: z.array(notificationTargetSchema).default([]) });

export interface ImportedTargets {
  saved: NotificationTarget[];
  skipped: { id: string; problems: string[] }[];
  /** Ziele, die wegen fehlender Geheimnisse ausgeschaltet angekommen sind (nur Namen der Geheimnisse, nie Werte) */
  disabled: { id: string; missing: string[] }[];
}

export class NotificationProblem extends Error {
  constructor(
    readonly code: "invalid" | "not_found" | "limit",
    message: string,
    readonly problems: string[] = [],
  ) {
    super(message);
    this.name = "NotificationProblem";
  }
}

const SAFE_PROJECT_ID = /^[A-Za-z0-9_-]{1,100}$/;

export class NotificationStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: { dataDir: string; vault: SecretsVault; quineHosts: readonly string[]; log: Logger }) {}

  private projectFile(projectId: string): string {
    if (!SAFE_PROJECT_ID.test(projectId)) throw new NotificationProblem("invalid", "Ungültige Projektkennung");
    return join(this.deps.dataDir, "projects", projectId, "notifications.json");
  }
  private get templateFile(): string {
    return join(this.deps.dataDir, "notification-templates.json");
  }

  private async read(file: string): Promise<NotificationTarget[]> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("Benachrichtigungs-Datei konnte nicht gelesen werden; es gilt: leer");
      return [];
    }
    try {
      return fileSchema.parse(JSON.parse(text)).targets;
    } catch {
      this.deps.log.warn("Benachrichtigungs-Datei ist beschädigt und wird ignoriert; es gilt: leer");
      return [];
    }
  }

  private async write(file: string, targets: NotificationTarget[]): Promise<void> {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ version: 1, targets }, null, 2)}\n`, "utf8");
    await rename(tmp, file);
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async check(scope: string, input: unknown): Promise<NotificationTarget> {
    const parsed = notificationTargetSchema.safeParse(input);
    if (!parsed.success) throw new NotificationProblem("invalid", "Ungültiges Ziel", parsed.error.issues.map((i) => `${i.path.join(".") || "ziel"}: ${i.message}`));
    const names = (await this.deps.vault.list(scope)).map((s) => s.name);
    const problems = validateTarget(parsed.data, { secretNames: new Set(names), quineHosts: this.deps.quineHosts, requireSecrets: parsed.data.enabled });
    if (problems.length > 0) throw new NotificationProblem("invalid", "Ungültiges Ziel", problems);
    return parsed.data;
  }

  list(projectId: string): Promise<NotificationTarget[]> {
    return this.read(this.projectFile(projectId));
  }

  async get(projectId: string, id: string): Promise<NotificationTarget | undefined> {
    return (await this.list(projectId)).find((t) => t.id === id);
  }

  /** Legt an oder ersetzt (nach `id`); höchstens 10 je Projekt */
  async put(projectId: string, input: unknown): Promise<NotificationTarget> {
    const target = await this.check(projectId, input);
    return this.serialize(async () => {
      const file = this.projectFile(projectId);
      const next = (await this.read(file)).filter((t) => t.id !== target.id);
      if (next.length >= MAX_TARGETS_PER_PROJECT) throw new NotificationProblem("limit", `Höchstens ${MAX_TARGETS_PER_PROJECT} Ziele je Projekt`);
      await this.write(file, [...next, target]);
      return target;
    });
  }

  async remove(projectId: string, id: string): Promise<void> {
    await this.serialize(async () => {
      const file = this.projectFile(projectId);
      const all = await this.read(file);
      if (!all.some((t) => t.id === id)) throw new NotificationProblem("not_found", `Ziel ${id} nicht gefunden`);
      await this.write(file, all.filter((t) => t.id !== id));
    });
  }

  /** Ersetzt die ganze Liste (Import); jedes Ziel wird geprüft */
  async replaceAll(projectId: string, inputs: unknown[]): Promise<NotificationTarget[]> {
    if (inputs.length > MAX_TARGETS_PER_PROJECT) throw new NotificationProblem("limit", `Höchstens ${MAX_TARGETS_PER_PROJECT} Ziele je Projekt`);
    const targets: NotificationTarget[] = [];
    for (const input of inputs) targets.push(await this.check(projectId, input));
    if (new Set(targets.map((t) => t.id)).size !== targets.length) throw new NotificationProblem("invalid", "Kennungen mehrfach vergeben");
    await this.serialize(() => this.write(this.projectFile(projectId), targets));
    return targets;
  }

  /**
   * Übernimmt Ziele aus einer Exportdatei (nie ein Fehler für die ganze Datei): jedes Ziel wird geprüft; die Markierung `internal` wird
   * immer zurückgesetzt (sie setzt nur ein Admin in der UI); fehlt ein Geheimnis im Tresor, kommt das Ziel ausgeschaltet an.
   * `scope`: Projekt-ID oder GLOBAL_SCOPE (Vorlagen; bestehende Vorlagen mit gleicher Kennung bleiben unverändert).
   */
  async importTargets(scope: string, inputs: readonly unknown[]): Promise<ImportedTargets> {
    const global = scope === GLOBAL_SCOPE;
    const have = new Set((await this.deps.vault.list(scope)).map((s) => s.name));
    const max = global ? MAX_TEMPLATES : MAX_TARGETS_PER_PROJECT;
    const saved: NotificationTarget[] = [];
    const skipped: { id: string; problems: string[] }[] = [];
    const disabled: { id: string; missing: string[] }[] = [];
    const existing = global ? await this.templates() : [];
    for (const input of inputs.slice(0, 50)) {
      const idOf = String((input as { id?: unknown } | null)?.id ?? "?").slice(0, 40);
      const parsed = notificationTargetSchema.safeParse(input);
      if (!parsed.success) {
        skipped.push({ id: idOf, problems: parsed.error.issues.map((i) => `${i.path.join(".") || "ziel"}: ${i.message}`) });
        continue;
      }
      const missing = [...new Set([parsed.data.url, parsed.data.topic, parsed.data.token].map((v) => secretNameOf(v)).filter((n): n is string => n !== undefined && !have.has(n)))];
      const target: NotificationTarget = { ...parsed.data, internal: false, enabled: parsed.data.enabled && missing.length === 0 };
      const problems = validateTarget(target, { secretNames: have, quineHosts: this.deps.quineHosts, requireSecrets: false });
      const duplicate = saved.some((t) => t.id === target.id) || (global && existing.some((t) => t.id === target.id));
      if (problems.length > 0 || duplicate || existing.length + saved.length >= max) {
        skipped.push({ id: target.id, problems: problems.length > 0 ? problems : ["doppelt oder über der Grenze"] });
        continue;
      }
      if (parsed.data.enabled && missing.length > 0) disabled.push({ id: target.id, missing });
      saved.push(target);
    }
    if (saved.length > 0) {
      await this.serialize(async () => {
        if (global) await this.write(this.templateFile, [...(await this.read(this.templateFile)), ...saved]);
        else await this.write(this.projectFile(scope), saved);
      });
    }
    return { saved, skipped, disabled };
  }

  // ---- Vorlagen ---------------------------------------------------------------

  templates(): Promise<NotificationTarget[]> {
    return this.read(this.templateFile);
  }

  async putTemplate(input: unknown): Promise<NotificationTarget> {
    const target = await this.check(GLOBAL_SCOPE, input);
    return this.serialize(async () => {
      const next = (await this.read(this.templateFile)).filter((t) => t.id !== target.id);
      if (next.length >= MAX_TEMPLATES) throw new NotificationProblem("limit", `Höchstens ${MAX_TEMPLATES} Vorlagen`);
      await this.write(this.templateFile, [...next, target]);
      return target;
    });
  }

  async removeTemplate(id: string): Promise<void> {
    await this.serialize(async () => {
      const all = await this.read(this.templateFile);
      if (!all.some((t) => t.id === id)) throw new NotificationProblem("not_found", `Vorlage ${id} nicht gefunden`);
      await this.write(this.templateFile, all.filter((t) => t.id !== id));
    });
  }

  /**
   * Übernimmt eine Vorlage ins Projekt (Kopie, danach unabhängig). Geheimnisse gelten je Projekt: Fehlen die referenzierten im Projekt,
   * wird das Ziel ausgeschaltet übernommen und die fehlenden Namen werden gemeldet.
   */
  async adoptTemplate(projectId: string, templateId: string, newId?: string): Promise<{ target: NotificationTarget; missingSecrets: string[] }> {
    const template = (await this.templates()).find((t) => t.id === templateId);
    if (!template) throw new NotificationProblem("not_found", `Vorlage ${templateId} nicht gefunden`);
    const have = new Set((await this.deps.vault.list(projectId)).map((s) => s.name));
    const refs = [template.url, template.topic, template.token].map((v) => secretNameOf(v)).filter((n): n is string => n !== undefined);
    const missingSecrets = [...new Set(refs.filter((n) => !have.has(n)))];
    const target = await this.put(projectId, { ...template, id: newId ?? template.id, enabled: template.enabled && missingSecrets.length === 0 });
    return { target, missingSecrets };
  }

  /** Verwendung der Geheimnisse eines Geltungsbereichs: Name → Ziel-IDs (damit ein verwendetes Geheimnis nicht gelöscht wird) */
  async usage(scope: string): Promise<Record<string, string[]>> {
    const targets = scope === GLOBAL_SCOPE ? await this.templates() : await this.list(scope);
    const out: Record<string, string[]> = {};
    for (const t of targets) {
      for (const v of [t.url, t.topic, t.token]) {
        const name = secretNameOf(v);
        if (name !== undefined) (out[name] ??= []).push(`notification:${t.id}`);
      }
    }
    return out;
  }
}

/**
 * Form eines Ziels für den Export: Verweise `secret:<name>` bleiben; Klartextwerte mit Zugangsdaten-Muster und jeder Klartext-Token entfallen
 * (so ein Ziel wird beim Import als ungültig übersprungen). Die Admin-Markierung `internal` wird nie exportiert.
 */
export function exportableTarget(t: NotificationTarget): NotificationTarget {
  const { url, topic, token, ...rest } = t;
  const safe = (v: string | undefined, plainOk: boolean): string | undefined => (v === undefined ? undefined : secretNameOf(v) !== undefined || (plainOk && !hasTokenPattern(v)) ? v : undefined);
  const out: NotificationTarget = { ...rest, internal: false };
  const u = safe(url, true);
  const tp = safe(topic, true);
  const tk = safe(token, false);
  if (u !== undefined) out.url = u;
  if (tp !== undefined) out.topic = tp;
  if (tk !== undefined) out.token = tk;
  return out;
}
