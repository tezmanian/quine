import { z } from "zod";

/**
 * Nutzlast der Nachweise (Entscheidung 0043, Baustein A). `EvidenceRecord` aus dem SDK bleibt unverändert; Art und Verweise stehen
 * als versionierter JSON-Text in `source`. Die Grenzen unten sind hart: die Datenbank begrenzt `source` nicht.
 */

export const EVIDENCE_KINDS = ["snippet", "run", "test", "screenshot", "note"] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** Höchstzahl der Zeilen eines Ausschnitts (Annahme des Betreibers) */
export const MAX_SNIPPET_LINES = 40;
/** Höchstlänge eines Ausschnitts/einer Kurzfassung in Zeichen */
export const MAX_EXCERPT_CHARS = 6000;
export const MAX_CLAIM_CHARS = 2000;
export const MAX_FIELD_CHARS = 1000;
export const MAX_NOTE_CHARS = 4000;
/** Höchstlänge des gespeicherten JSON-Texts in `source` */
export const MAX_SOURCE_CHARS = 16000;

const SHA256 = /^[0-9a-f]{64}$/;
const short = (max: number) => z.string().trim().min(1).max(max);

/** Verweis auf eine Datei im Datenordner (`<dataDir>/evidence/<projectId>/<sha256>`) */
export const fileRefSchema = z
  .object({ name: short(200), sha256: z.string().regex(SHA256), bytes: z.number().int().min(0).max(1024 * 1024 * 1024) })
  .strict();
export type EvidenceFileRef = z.infer<typeof fileRefSchema>;

const excerpt = z.string().max(MAX_EXCERPT_CHARS);

const snippetRef = z
  .object({
    file: short(500),
    from: z.number().int().min(1),
    to: z.number().int().min(1),
    commit: z.string().trim().max(100).optional(),
    code: excerpt,
    origin: short(500),
    license: z.string().trim().max(100).optional(),
  })
  .strict()
  .refine((r) => r.to >= r.from, { message: "to muss ≥ from sein", path: ["to"] })
  .refine((r) => r.code.split("\n").length <= MAX_SNIPPET_LINES, { message: `Ein Ausschnitt hat höchstens ${MAX_SNIPPET_LINES} Zeilen`, path: ["code"] });
const runRef = z.object({ runId: short(100), phase: short(40), excerpt, file: fileRefSchema.optional() }).strict();
const testRef = z.object({ command: short(500), result: z.enum(["green", "red"]), summary: excerpt, file: fileRefSchema.optional() }).strict();
const screenshotRef = z.object({ name: short(200), sha256: z.string().regex(SHA256), bytes: z.number().int().min(1), page: short(300) }).strict();
const noteRef = z.object({ text: short(MAX_NOTE_CHARS) }).strict();

/** Lebende Nutzlast, je Art mit eigenem `ref` */
export const livePayloadSchema = z.discriminatedUnion("kind", [
  z.object({ version: z.literal(1), kind: z.literal("snippet"), ref: snippetRef }).strict(),
  z.object({ version: z.literal(1), kind: z.literal("run"), ref: runRef }).strict(),
  z.object({ version: z.literal(1), kind: z.literal("test"), ref: testRef }).strict(),
  z.object({ version: z.literal(1), kind: z.literal("screenshot"), ref: screenshotRef }).strict(),
  z.object({ version: z.literal(1), kind: z.literal("note"), ref: noteRef }).strict(),
]);
export type EvidencePayload = z.infer<typeof livePayloadSchema>;

/** Löschmarker: Inhalt und Datei sind weg, der Datensatz bleibt, damit zitierte Nachweise als „gelöscht“ erscheinen */
export const tombstoneSchema = z.object({ version: z.literal(1), kind: z.enum(EVIDENCE_KINDS), deleted: z.literal(true) }).strict();
export type EvidenceTombstone = z.infer<typeof tombstoneSchema>;

export type DecodedSource =
  | { state: "payload"; payload: EvidencePayload }
  | { state: "deleted"; kind: EvidenceKind }
  /** Freier oder fremder Text in `source` (vor Baustein A, anderes Format): wird als Notiz ohne Nutzlast ausgegeben */
  | { state: "legacy"; text: string };

/** Schreibt die Nutzlast als JSON-Text; wirft, wenn sie das Schema oder `MAX_SOURCE_CHARS` verletzt. */
export function encodePayload(payload: EvidencePayload | EvidenceTombstone): string {
  const parsed = "deleted" in payload ? tombstoneSchema.parse(payload) : livePayloadSchema.parse(payload);
  const text = JSON.stringify(parsed);
  if (text.length > MAX_SOURCE_CHARS) throw new RangeError(`Die Nutzlast ist länger als ${MAX_SOURCE_CHARS} Zeichen`);
  return text;
}

/** Liest `source`; scheitert nie: Unbekanntes wird `legacy`. */
export function decodeSource(source: string): DecodedSource {
  let json: unknown;
  try {
    json = JSON.parse(source);
  } catch {
    return { state: "legacy", text: source };
  }
  const dead = tombstoneSchema.safeParse(json);
  if (dead.success) return { state: "deleted", kind: dead.data.kind };
  const live = livePayloadSchema.safeParse(json);
  if (live.success) return { state: "payload", payload: live.data };
  return { state: "legacy", text: source };
}

/** Kürzt auf höchstens `maxLines` Zeilen und `maxChars` Zeichen (CRLF wird zu LF). */
export function clipLines(text: string, maxLines: number = MAX_SNIPPET_LINES, maxChars: number = MAX_EXCERPT_CHARS): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const kept = lines.slice(0, maxLines).join("\n");
  return kept.length > maxChars ? kept.slice(0, maxChars) : kept;
}
