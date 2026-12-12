"use client";

import { useActionState, useState } from "react";
import { applySkillUpdateAction, previewSkillUpdateAction, type SkillActionState } from "@/app/actions";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/provider";
import { canApply, diffLineKind, shortCommit, type SkillPreview } from "@/lib/skills";
import { FormFeedback } from "./form-feedback";

/** Diff-Ansicht eines Updates: Dateiliste (neu, geändert, gelöscht), Textdiff, Hinweis auf neue Skripte, Ergebnis der Prüfung */
export function SkillDiffView({ preview }: { preview: SkillPreview }) {
  const t = useT();
  const d = preview.diff;
  const list = (key: string, paths: string[]) =>
    paths.length === 0 ? null : (
      <p data-testid={`diff-${key}`}>
        <strong>{t(`skills.diff.${key}`)}:</strong> <span className="font-mono">{paths.join(", ")}</span>
      </p>
    );
  return (
    <div className="space-y-3 text-sm" data-testid="skill-diff">
      {!preview.check.ok && (
        <Alert variant="destructive" data-testid="diff-check-failed">
          <p className="font-medium">{t("skills.diff.checkFailed")}</p>
          <ul className="list-disc pl-5">{preview.check.errors.map((e) => <li key={e}>{e}</li>)}</ul>
        </Alert>
      )}
      {preview.upToDate && <p data-testid="diff-uptodate">{t("skills.diff.upToDate")}</p>}
      {d.newScripts.length > 0 && (
        <Alert variant="warning" data-testid="diff-new-scripts">
          <p className="font-medium">{t("skills.diff.newScripts")}</p>
          <p className="font-mono">{d.newScripts.join(", ")}</p>
        </Alert>
      )}
      {list("added", d.added)}
      {list("changed", d.changed)}
      {list("removed", d.removed)}
      {d.text.map((f) => (
        <div key={f.path} className="rounded-md border" data-testid={`diff-file-${f.path}`}>
          <p className="border-b bg-muted px-2 py-1 font-mono text-xs">{f.path}</p>
          <pre className="overflow-x-auto p-2 font-mono text-xs">
            {f.lines.map((l, i) => (
              <span key={i} className={diffLineKind(l) === "add" ? "block bg-green-100 text-green-900" : diffLineKind(l) === "del" ? "block bg-red-100 text-red-900" : "block"}>
                {l}
              </span>
            ))}
          </pre>
        </div>
      ))}
      {d.truncated && <p className="text-muted-foreground">{t("skills.diff.truncated")}</p>}
    </div>
  );
}

/** Update in zwei Schritten: Vorschau holen, Unterschied prüfen, ausdrücklich bestätigen. Kein stilles Nachziehen. */
export function SkillUpdate({ name, currentCommit }: { name: string; currentCommit?: string | undefined }) {
  const t = useT();
  const [pv, previewAction, previewing] = useActionState<SkillActionState | undefined, FormData>(previewSkillUpdateAction, undefined);
  const [ap, applyAction, applying] = useActionState<SkillActionState | undefined, FormData>(applySkillUpdateAction, undefined);
  const [confirmed, setConfirmed] = useState(false);
  const [scriptsOk, setScriptsOk] = useState(false);
  const preview = ap?.ok ? undefined : pv?.preview;
  return (
    <section className="space-y-3 rounded-md border p-4" data-testid="skill-update">
      <h2 className="text-lg font-medium">{t("skills.update.title")}</h2>
      <p className="text-sm text-muted-foreground">{t("skills.update.intro", { commit: shortCommit(currentCommit) })}</p>
      <form action={previewAction}>
        <input type="hidden" name="name" value={name} />
        <Button type="submit" variant="secondary" disabled={previewing} data-testid="skill-preview">
          {previewing ? t("skills.update.checking") : t("skills.update.check")}
        </Button>
      </form>
      {pv && !pv.ok && <FormFeedback state={pv} />}
      {preview && (
        <div className="space-y-3">
          <p className="text-sm" data-testid="preview-commits">
            {t("skills.update.commits", { from: shortCommit(preview.currentCommit), to: shortCommit(preview.commit) })}
          </p>
          <SkillDiffView preview={preview} />
          {preview.token !== undefined && preview.check.ok && !preview.upToDate && (
            <form action={applyAction} className="space-y-2" data-testid="skill-apply-form">
              <input type="hidden" name="name" value={name} />
              <input type="hidden" name="token" value={preview.token} />
              <input type="hidden" name="commit" value={preview.commit} />
              {preview.diff.newScripts.length > 0 && <input type="hidden" name="scripts" value="required" />}
              {preview.diff.newScripts.length > 0 && (
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" name="confirmScripts" value="yes" checked={scriptsOk} onChange={(e) => setScriptsOk(e.target.checked)} data-testid="confirm-scripts" />
                  <span>{t("skills.update.confirmScripts")}</span>
                </label>
              )}
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" name="confirm" value="yes" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} data-testid="confirm-update" />
                <span>{t("skills.update.confirm", { commit: shortCommit(preview.commit) })}</span>
              </label>
              <Button type="submit" disabled={applying || !canApply(preview, confirmed, scriptsOk)} data-testid="skill-apply">
                {t("skills.update.apply")}
              </Button>
            </form>
          )}
        </div>
      )}
      <FormFeedback state={ap} />
    </section>
  );
}
