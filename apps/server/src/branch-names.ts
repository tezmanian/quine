import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { buildBranchName, slugify, type BranchVars } from "@quine/core";
import type { Id, Logger, Project, Task } from "@quine/plugin-sdk";
import { REGISTRY, type SettingsService, type StringSettingDef } from "./settings.js";

const stateSchema = z.object({ tasks: z.record(z.string()).default({}) });
type State = z.infer<typeof stateSchema>;

export interface BranchNamesDeps {
  settings: Pick<SettingsService, "resolve">;
  dataDir: string;
  log: Logger;
  /** Ticket-Typ der Aufgabe (`ticket-kinds.json`); ohne oder ohne Typ: leer */
  kindOf?: (taskId: Id) => Promise<string | undefined>;
}

const TEMPLATE_DEF = REGISTRY.find((e): e is StringSettingDef => e.key === "scm.branchTemplate" && e.type === "string");

/** Variablen der Vorlage für eine Aufgabe. `ticket.key` und `kind` sind immer gesetzt, aber leer, solange Tracker sie nicht liefern. */
export function branchVars(task: Task, project: Project, kind = ""): BranchVars {
  return {
    ticket: { id: task.source.externalId ?? "", key: "" },
    task: { id: task.id },
    title: task.title,
    project: { slug: slugify(project.name) },
    kind,
  };
}

/**
 * Branch-Namen je Aufgabe (`scm.branchTemplate`): wird einmal beim ersten Build gebildet und in `<dataDir>/branch-names.json`
 * gespeichert; spätere Titeländerungen benennen nichts um. Nur der Server schreibt die Datei.
 */
export class BranchNames {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: BranchNamesDeps) {
    this.file = join(deps.dataDir, "branch-names.json");
  }

  template(projectId: Id): string {
    return TEMPLATE_DEF ? this.deps.settings.resolve(TEMPLATE_DEF, projectId).value : "{{ task.id }}";
  }

  /**
   * Gespeicherter Name der Aufgabe, sonst wird er gebildet und gespeichert. Hat die Aufgabe schon einen PR (`hasPullRequest`),
   * aber keinen Eintrag (Datei verloren, alter Stand), bleibt es bei `quine/<task-id>`: nichts wird umbenannt.
   */
  nameFor(task: Task, project: Project, hasPullRequest: boolean): Promise<string> {
    const run = this.chain.then(async () => {
      const state = await this.load();
      const stored = state.tasks[task.id];
      if (stored) return stored;
      let name = `quine/${task.id}`;
      if (!hasPullRequest) {
        const taken = Object.entries(state.tasks).filter(([id]) => id !== task.id).map(([, n]) => n);
        const result = buildBranchName({ template: this.template(project.id), vars: branchVars(task, project, (await this.deps.kindOf?.(task.id).catch(() => undefined)) ?? ""), taskId: task.id, taken });
        if (result.fallbackReason) this.deps.log.warn("scm.branchTemplate: Rückfall auf den Standard-Branch-Namen", { taskId: task.id, reason: result.fallbackReason });
        name = result.name;
      }
      const next = structuredClone(state);
      next.tasks[task.id] = name;
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      await rename(tmp, this.file);
      this.state = next;
      return name;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Wartet auf laufende Schreibvorgänge (beim Beenden des Servers). */
  async flush(): Promise<void> {
    await this.chain;
  }

  private load(): Promise<State> {
    if (this.state) return Promise.resolve(this.state);
    this.loading ??= readFile(this.file, "utf8")
      .then((text) => stateSchema.parse(JSON.parse(text)))
      .catch(() => stateSchema.parse({}))
      .then((s) => (this.state = s));
    return this.loading;
  }
}
