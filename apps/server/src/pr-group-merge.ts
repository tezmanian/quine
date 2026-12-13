import type { Project, Task } from "@quine/plugin-sdk";
import type { AutoMerge } from "./auto-merge.js";
import type { PrGroupStore } from "./pr-groups.js";
import type { ScmEntry } from "./pull-requests.js";
import type { MergedPr, MergeResult, PrRef } from "./review-diff.js";

/**
 * Merge einer PR-Gruppe nach `mergeOrder` (Entscheidung 0039, Baustein B, Abschnitt 5). Der Merge-Knopf (`ReviewChanges.merge`) und der
 * Auto-Merge (`AutoMerge.evaluateGroup`) benutzen dieselbe Logik:
 *
 *  1. Vorab-Prüfung aller PRs (`dryRun`, mit `merges: n` für das Tageslimit): Scheitert eine, wird nichts gemergt.
 *  2. Mergen nacheinander in der Reihenfolge der Gruppe; `finalize` (Aufgabe nach `done`) nur beim letzten Mitglied.
 *  3. Scheitert ein Merge mitten in der Gruppe: Gruppe `stopped`, Kommentar in allen PRs und Meldung „braucht dich“; es wird nichts
 *     zurückgerollt. Ein neuer Versuch setzt bei den offenen Mitgliedern fort.
 */

export interface GroupMergeDeps {
  autoMerge: Pick<AutoMerge, "mergeByHand">;
  /** SCM-Eintrag des Mitglieds (sein eigenes Plugin, nicht das des Projekts) */
  scmFor: (ref: PrRef, project: Project) => ScmEntry | undefined;
  groups?: Pick<PrGroupStore, "setStatus" | "markMerged" | "markStopped"> | undefined;
  /** Nach dem Stopp: Kommentar in allen PRs und Benachrichtigung (Sache des Aufrufers, Fehler halten nichts auf) */
  stopped?: (input: { task: Task; project: Project; refs: readonly PrRef[]; merged: readonly MergedPr[]; failed: PrRef; reason: string }) => Promise<void>;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0]?.slice(0, 300) ?? "";

export async function mergeGroup(
  deps: GroupMergeDeps,
  task: Task,
  project: Project,
  refs: readonly PrRef[],
  opts: { by: string; auto?: boolean; heads?: Readonly<Record<string, string>> },
): Promise<MergeResult> {
  const heads = opts.heads ?? {};
  const where = (ref: PrRef) => ({ repoId: ref.repoId, number: ref.number, url: ref.url });
  const asProject = (ref: PrRef): Project => ({ ...project, repoUrl: ref.repoUrl, ...(ref.scmPlugin === undefined ? {} : { scmPlugin: ref.scmPlugin }) });
  const unsupported: MergeResult = { kind: "blocked", code: "unsupported", text: "Das SCM-Plugin kann hier nicht mergen.", merged: [] };
  const entries = new Map<string, ScmEntry>();
  for (const ref of refs) {
    const entry = deps.scmFor(ref, project);
    if (!entry) return unsupported;
    entries.set(ref.repoId, entry);
  }
  const common = (ref: PrRef) => ({ ...(opts.auto === true ? { auto: true } : {}), ...(heads[ref.repoId] === undefined ? {} : { expectedHead: heads[ref.repoId] }) });
  for (const ref of refs) {
    const out = await deps.autoMerge.mergeByHand(task, asProject(ref), entries.get(ref.repoId) as ScmEntry, { number: ref.number, url: ref.url }, opts.by, { dryRun: true, merges: refs.length, ...common(ref) });
    if (out.kind === "blocked") return { kind: "blocked", code: out.code, text: refs.length > 1 ? `${ref.repoId} #${ref.number}: ${out.text}` : out.text, pullRequest: where(ref), merged: [] };
  }
  await deps.groups?.setStatus(task, "merging");
  const merged: MergedPr[] = [];
  const stop = async (ref: PrRef, reason: string): Promise<void> => {
    if (merged.length === 0) {
      // Nichts ist gemergt: keine Teilgruppe, die Gruppe bleibt offen
      await deps.groups?.setStatus(task, "open");
      return;
    }
    await deps.groups?.markStopped(task, `${ref.repoId} #${ref.number}: ${reason}`);
    try {
      await deps.stopped?.({ task, project, refs, merged, failed: ref, reason });
    } catch {
      /* Zusatz: der Stopp steht in pr-groups.json */
    }
  };
  for (const [n, ref] of refs.entries()) {
    let out: Awaited<ReturnType<typeof deps.autoMerge.mergeByHand>>;
    try {
      out = await deps.autoMerge.mergeByHand(task, asProject(ref), entries.get(ref.repoId) as ScmEntry, { number: ref.number, url: ref.url }, opts.by, { finalize: n === refs.length - 1, ...common(ref) });
    } catch (error) {
      await stop(ref, message(error));
      throw error;
    }
    if (out.kind === "merged") {
      merged.push({ repoId: ref.repoId, number: ref.number, sha: out.sha });
      await deps.groups?.markMerged(task, ref.repoId, out.sha);
      continue;
    }
    const text = out.kind === "blocked" ? out.text : "Der Pull Request ist nicht mehr offen.";
    await stop(ref, text);
    const code = out.kind === "blocked" ? out.code : "head-changed";
    return { kind: "blocked", code, text: merged.length > 0 ? `${ref.repoId} #${ref.number}: ${text} (bereits gemergt: ${merged.map((m) => `${m.repoId} #${m.number}`).join(", ")})` : text, pullRequest: where(ref), merged };
  }
  return { kind: "merged", merged };
}
