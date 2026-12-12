import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Actor } from "./auth.js";
import { ApiError, notFound } from "./errors.js";
import type { Quine } from "./quine.js";
import { SKILL_NAME } from "./settings.js";
import { STAND } from "./skill-collection.js";
import { validateRef, validateSubdir } from "./skill-git.js";
import { MAX_SKILL_BYTES, MAX_SKILL_FILES, pathProblem, type SkillFile } from "./skill-validate.js";
import { ZipError, readZip } from "./skill-zip.js";

/**
 * API der Skill-Sammlung (Entscheidung 0036, Baustein D). Alle Wege nur für Admins (`skills.manage`, siehe roles.ts). Der Upload ist
 * ein roher Zip-Body (`application/zip`), kein Multipart: Größe und Rate werden vor dem Lesen begrenzt. Audit-Einträge nennen Name,
 * Stand und Quelle, nie Dateiinhalte.
 */

/** Größe des hochgeladenen (gepackten) Archivs; entpackt gilt `MAX_SKILL_BYTES` */
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const UPLOADS_PER_MINUTE = 20;

const gitBody = z.object({ url: z.string().min(1).max(300), ref: z.string().max(100).optional(), subdir: z.string().max(200).optional() }).strict();
const applyBody = z.object({ token: z.string().min(1).max(100), commit: z.string().regex(/^[0-9a-f]{40,64}$/) }).strict();

async function readJson<S extends z.ZodTypeAny>(c: Context, schema: S): Promise<z.infer<S>> {
  const text = await c.req.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_json", "Anfrage ist kein gültiges JSON");
  }
  return schema.parse(json) as z.infer<S>;
}

async function readLimited(c: Context, max: number): Promise<Buffer> {
  const tooLarge = (): ApiError => new ApiError(413, "skill_too_large", `Der Upload ist größer als ${max} Bytes`);
  const declared = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) throw tooLarge();
  const body = c.req.raw.body;
  if (!body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Zip-Einträge → Dateien. Ein einziger Wurzelordner um alles (`<name>/SKILL.md`) wird ausdrücklich abgelöst; sonst unverändert. */
export function filesFromZip(buf: Buffer): SkillFile[] {
  let entries;
  try {
    entries = readZip(buf, { maxEntries: MAX_SKILL_FILES * 2, maxTotalBytes: MAX_SKILL_BYTES });
  } catch (error) {
    if (error instanceof ZipError) throw new ApiError(422, "invalid_skill", error.message);
    throw error;
  }
  const files = entries.filter((e) => !e.path.endsWith("/")).map((e) => ({ path: e.path, data: e.data, mode: e.mode, kind: e.kind }) satisfies SkillFile);
  const hasRoot = files.some((f) => f.path === "SKILL.md");
  if (!hasRoot && files.length > 0) {
    const first = files[0]?.path.split("/")[0] ?? "";
    const prefix = `${first}/`;
    if (SKILL_NAME.test(first) && files.every((f) => f.path.startsWith(prefix) && pathProblem(f.path) === null) && files.some((f) => f.path === `${prefix}SKILL.md`)) {
      return files.map((f) => ({ ...f, path: f.path.slice(prefix.length) }));
    }
  }
  return files;
}

export function mountSkills(api: Hono, quine: Quine, actorOf: (c: Context) => Actor): void {
  const { skillStore: store, skillUpdates: updates, log } = quine;
  const recent: number[] = [];
  const rate = (): void => {
    const now = Date.now();
    while (recent.length > 0 && (recent[0] as number) < now - 60_000) recent.shift();
    if (recent.length >= UPLOADS_PER_MINUTE) throw new ApiError(429, "rate_limited", "Zu viele Uploads; bitte kurz warten");
    recent.push(now);
  };
  const name = (c: Context): string => {
    const n = c.req.param("name") ?? "";
    if (!SKILL_NAME.test(n)) throw notFound("Skill", n.slice(0, 40));
    return n;
  };
  const usage = async (n: string) => (await quine.skillUsage.profiles(n));

  api.get("/skills", async (c) => c.json({ skills: await store.list() }));

  api.post("/skills/git", async (c) => {
    rate();
    const body = await readJson(c, gitBody);
    const ref = body.ref === undefined || body.ref === "" ? "HEAD" : body.ref === "HEAD" ? "HEAD" : validateRef(body.ref);
    const result = await updates.addFromGit({ url: body.url, ref, subdir: validateSubdir(body.subdir ?? "") }, actorOf(c).id);
    log.info("Skill aus Git hinzugefügt", { by: actorOf(c).id, name: result.name, stand: result.stand, commit: result.commit });
    return c.json(result, result.created ? 201 : 200);
  });

  api.post("/skills", async (c) => {
    rate();
    const files = filesFromZip(await readLimited(c, MAX_UPLOAD_BYTES));
    const result = await store.add(files, { source: "upload", by: actorOf(c).id });
    log.info("Skill hochgeladen", { by: actorOf(c).id, name: result.name, stand: result.stand });
    const summary = (await store.get(result.name))?.scripts ?? false;
    return c.json({ ...result, scripts: summary }, result.created ? 201 : 200);
  });

  api.get("/skills/:name", async (c) => {
    const n = name(c);
    const skill = await store.get(n);
    if (!skill) throw notFound("Skill", n);
    return c.json({ ...skill, usedBy: await usage(n) });
  });

  api.post("/skills/:name/update/preview", async (c) => c.json(await updates.preview(name(c))));
  api.post("/skills/:name/update/apply", async (c) => {
    const n = name(c);
    const body = await readJson(c, applyBody);
    const result = await updates.apply(n, body, actorOf(c).id);
    log.info("Skill aktualisiert", { by: actorOf(c).id, name: n, stand: result.stand, commit: result.commit });
    return c.json(result);
  });

  api.delete("/skills/:name", async (c) => {
    const n = name(c);
    await store.remove(n);
    log.info("Skill gelöscht", { by: actorOf(c).id, name: n });
    return c.body(null, 204);
  });

  api.delete("/skills/:name/:stand", async (c) => {
    const n = name(c);
    const stand = c.req.param("stand") ?? "";
    if (!STAND.test(stand)) throw notFound("Stand", stand.slice(0, 40));
    await store.removeStand(n, stand);
    log.info("Skill-Stand gelöscht", { by: actorOf(c).id, name: n, stand });
    return c.body(null, 204);
  });

  api.get("/skills/:name/:stand/files", async (c) => {
    const n = name(c);
    const stand = c.req.param("stand") ?? "";
    if (!STAND.test(stand) || !store.has(n, stand)) throw notFound("Stand", stand.slice(0, 40));
    const files = await store.readTree(n, stand);
    const md = files.find((f) => f.path === "SKILL.md");
    return c.json({
      name: n,
      stand,
      files: files.map((f) => ({ path: f.path, size: f.data.length, exec: ((f.mode ?? 0) & 0o111) !== 0 })).sort((a, b) => (a.path < b.path ? -1 : 1)),
      skillMd: md ? md.data.toString("utf8").slice(0, 20_000) : "",
    });
  });
}
