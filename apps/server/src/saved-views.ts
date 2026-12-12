import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger } from "@quine/plugin-sdk";
import type { Actor } from "./auth.js";
import { ApiError, notFound } from "./errors.js";
import { uuidv7 } from "./ids.js";

/**
 * Gespeicherte Ansichten von Board und Archiv je Benutzer. Die Datei `<dataDir>/saved-views.json` liegt wie `api-tokens.json`
 * neben der Datenbank (das Plugin-SDK kennt keinen Speicher je Benutzer, inbox/2026-12-12-saved-views-speicher.md): nur der
 * Server schreibt, atomar (temporäre Datei, dann `rename`), Schreibvorgänge nacheinander. Die Datei gehört nicht in Export/Import.
 */

export const VIEW_SCOPES = ["board", "archive"] as const;
export type ViewScope = (typeof VIEW_SCOPES)[number];
export const MAX_VIEWS_PER_USER = 30;
export const MAX_VIEW_NAME = 60;
const MAX_VALUE = 200;

/** Erlaubte URL-Parameter je Bereich; alles andere (z. B. `page`) wird verworfen. */
export const VIEW_PARAMS: Readonly<Record<ViewScope, readonly string[]>> = {
  board: ["q", "filter", "status", "project", "sort", "dir"],
  archive: ["status", "q", "project", "from", "to", "sort", "dir", "archived"],
};

const record = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  name: z.string().min(1),
  scope: z.enum(VIEW_SCOPES),
  query: z.record(z.string()),
  isDefault: z.boolean(),
  createdAt: z.string(),
});
const stateSchema = z.object({ views: z.array(record).default([]) });
type State = z.infer<typeof stateSchema>;
export type SavedView = z.infer<typeof record>;

/** Wirft unbekannte Parameter, leere und zu lange Werte weg. */
export function cleanQuery(scope: ViewScope, query: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of VIEW_PARAMS[scope]) {
    const value = query[key];
    if (typeof value === "string" && value !== "" && value.length <= MAX_VALUE) out[key] = value;
  }
  return out;
}

export const createViewBody = z
  .object({
    name: z.string().trim().min(1, "Name ist Pflicht").max(MAX_VIEW_NAME),
    scope: z.enum(VIEW_SCOPES),
    query: z.record(z.unknown()).default({}),
    isDefault: z.boolean().default(false),
  })
  .strict();

export const patchViewBody = z
  .object({ name: z.string().trim().min(1, "Name ist Pflicht").max(MAX_VIEW_NAME).optional(), isDefault: z.boolean().optional() })
  .strict()
  .refine((b) => b.name !== undefined || b.isDefault !== undefined, "Nichts zu ändern");

export interface SavedViewDeps {
  dataDir: string;
  log: Logger;
  now: () => Date;
}

export class SavedViewStore {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: SavedViewDeps) {
    this.file = join(deps.dataDir, "saved-views.json");
  }

  private requireUser(actor: Actor): void {
    if (actor.id === "system") throw new ApiError(400, "views_need_user", "Gespeicherte Ansichten gehören einem angemeldeten Benutzer");
  }

  /** Eigene Ansichten (optional eines Bereichs), nach Name sortiert. */
  async list(actor: Actor, scope?: ViewScope): Promise<SavedView[]> {
    this.requireUser(actor);
    await this.chain;
    return (await this.load()).views.filter((v) => v.userId === actor.id && (scope === undefined || v.scope === scope)).sort((a, b) => a.name.localeCompare(b.name));
  }

  async create(actor: Actor, input: z.infer<typeof createViewBody>): Promise<SavedView> {
    this.requireUser(actor);
    const view: SavedView = {
      id: uuidv7(),
      userId: actor.id,
      name: input.name,
      scope: input.scope,
      query: cleanQuery(input.scope, input.query),
      isDefault: input.isDefault,
      createdAt: this.deps.now().toISOString(),
    };
    await this.change((state) => {
      const own = state.views.filter((v) => v.userId === actor.id);
      if (own.length >= MAX_VIEWS_PER_USER) throw new ApiError(409, "too_many_views", `Höchstens ${MAX_VIEWS_PER_USER} gespeicherte Ansichten je Benutzer`);
      this.assertNameFree(own, view.scope, view.name);
      if (view.isDefault) this.clearDefault(own, view.scope);
      state.views.push(view);
    });
    return view;
  }

  async update(actor: Actor, id: Id, patch: z.infer<typeof patchViewBody>): Promise<SavedView> {
    this.requireUser(actor);
    let result: SavedView | undefined;
    await this.change((state) => {
      const own = state.views.filter((v) => v.userId === actor.id);
      const view = own.find((v) => v.id === id);
      if (!view) throw notFound("Ansicht", id);
      if (patch.name !== undefined && patch.name !== view.name) {
        this.assertNameFree(own.filter((v) => v.id !== id), view.scope, patch.name);
        view.name = patch.name;
      }
      if (patch.isDefault !== undefined) {
        if (patch.isDefault) this.clearDefault(own, view.scope);
        view.isDefault = patch.isDefault;
      }
      result = { ...view };
    });
    return result as SavedView;
  }

  async remove(actor: Actor, id: Id): Promise<void> {
    this.requireUser(actor);
    await this.change((state) => {
      const index = state.views.findIndex((v) => v.id === id && v.userId === actor.id);
      if (index < 0) throw notFound("Ansicht", id);
      state.views.splice(index, 1);
    });
  }

  private assertNameFree(views: readonly SavedView[], scope: ViewScope, name: string): void {
    if (views.some((v) => v.scope === scope && v.name.toLowerCase() === name.toLowerCase())) {
      throw new ApiError(409, "view_name_taken", `Es gibt schon eine Ansicht „${name}“`);
    }
  }

  private clearDefault(views: readonly SavedView[], scope: ViewScope): void {
    for (const v of views) if (v.scope === scope) v.isDefault = false;
  }

  /** Ändert den Stand: Kopie, schreiben, dann übernehmen. Wirft `mutate`, bleibt alles beim Alten. */
  private async change(mutate: (state: State) => void): Promise<void> {
    const job = this.chain.then(async () => {
      const next: State = structuredClone(await this.load());
      mutate(next);
      await this.write(next);
      this.state = next;
    });
    this.chain = job.catch(() => undefined);
    await job;
  }

  private load(): Promise<State> {
    if (this.state) return Promise.resolve(this.state);
    this.loading ??= this.read().then((s) => (this.state = s));
    return this.loading;
  }

  private async read(): Promise<State> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("saved-views.json konnte nicht gelesen werden; es gilt: keine Ansichten", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { views: [] };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("saved-views.json ist beschädigt und wird ignoriert; es gilt: keine Ansichten", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { views: [] };
    }
  }

  private async write(state: State): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, this.file);
  }
}
