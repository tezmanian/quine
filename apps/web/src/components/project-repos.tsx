"use client";

import { useActionState, useState } from "react";
import { checkReposAction, saveReposAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { FormFeedback } from "@/components/form-feedback";
import { NoPermission } from "@/components/no-permission";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/i18n/provider";
import { MAX_EXTRA_REPOS, addRepo, formsFromRepos, moveRepo, removeRepo, reposBody, validateForms, type RepoForm } from "@/lib/repos";
import type { ProjectRepo, RepoCheckResult } from "@/lib/types";

type Field = "id" | "repoUrl" | "scmPlugin" | "base" | "description" | "setupCommand" | "checksCommand";
const FIELDS: { field: Field; label: string; hint?: string; wide?: boolean }[] = [
  { field: "id", label: "repos.field.id", hint: "repos.field.idHint" },
  { field: "repoUrl", label: "repos.field.repoUrl", wide: true },
  { field: "scmPlugin", label: "repos.field.scmPlugin" },
  { field: "base", label: "repos.field.base", hint: "repos.field.baseHint" },
  { field: "description", label: "repos.field.description", wide: true },
  { field: "setupCommand", label: "repos.field.setupCommand", wide: true },
  { field: "checksCommand", label: "repos.field.checksCommand", wide: true },
];

function CheckResult({ result }: { result: RepoCheckResult }) {
  const t = useT();
  return (
    <li className="flex flex-wrap items-center gap-2 text-sm" data-testid={`repo-check-${result.id}`} data-ok={result.ok}>
      <Badge variant={result.ok ? "secondary" : "destructive"}>{result.ok ? t("repos.check.result.ok") : t("repos.check.result.failed")}</Badge>
      <span className="font-medium">{result.id}</span>
      <span>{t(`repos.check.code.${result.code}`)}</span>
      {!result.ok && result.text !== "" && <span className="text-muted-foreground">({result.text})</span>}
    </li>
  );
}

/**
 * Projekt › Repos (Entscheidung 0039, Baustein C): Haupt-Repo (nur Anzeige, es gehört zu den Projekteinstellungen), weitere Repos als
 * Liste mit Reihenfolge des Merges, Speichern und Verbindungstest. Nur mit dem Recht `manageRepos` in diesem Projekt; sonst der Hinweis.
 * Der Server prüft jede Änderung selbst.
 */
export function ProjectRepos({ projectId, main, repos, limit = MAX_EXTRA_REPOS }: { projectId: string; main: { id: string; repoUrl: string; scmPlugin: string }; repos: ProjectRepo[]; limit?: number }) {
  const t = useT();
  const allowed = useCan("manageRepos", projectId);
  const [forms, setForms] = useState<RepoForm[]>(() => formsFromRepos(repos));
  const [saveState, save, savePending] = useActionState(saveReposAction, undefined);
  const [checkState, check, checkPending] = useActionState(checkReposAction, undefined);
  if (!allowed) return <NoPermission action="manageRepos" what={t("repos.permissionWhat")} />;
  const problems = validateForms(forms, main);
  const change = (key: string, field: Field, value: string): void => setForms((fs) => fs.map((f) => (f.key === key ? { ...f, [field]: value } : f)));
  return (
    <div className="space-y-4" data-testid="project-repos">
      <p className="text-sm text-muted-foreground">{t("repos.intro", { max: limit })}</p>
      <section className="space-y-1 rounded-lg border p-3" data-testid="repos-main">
        <h3 className="text-sm font-semibold">{t("repos.main.title")}</h3>
        <p className="break-all text-sm">{main.repoUrl}</p>
        <p className="text-xs text-muted-foreground">
          {t("repos.main.id", { id: main.id })} · {main.scmPlugin}
        </p>
        <p className="text-xs text-muted-foreground">{t("repos.main.hint")}</p>
      </section>
      <section className="space-y-3" data-testid="repos-extra">
        <h3 className="text-sm font-semibold">
          {t("repos.extra.title")} <span className="font-normal text-muted-foreground">({t("repos.extra.limit", { count: forms.length, max: limit })})</span>
        </h3>
        {forms.length === 0 && (
          <p className="text-sm text-muted-foreground" data-testid="repos-empty">
            {t("repos.extra.empty")}
          </p>
        )}
        {forms.map((f, i) => (
          <div key={f.key} className="space-y-2 rounded-lg border p-3" data-testid={`repo-row-${i}`}>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary" data-testid={`repo-order-${i}`}>
                {t("repos.order.label", { n: i + 1 })}
              </Badge>
              <Button type="button" size="sm" variant="outline" disabled={i === 0} onClick={() => setForms((fs) => moveRepo(fs, f.key, -1))} data-testid={`repo-up-${i}`}>
                ↑ {t("repos.order.up")}
              </Button>
              <Button type="button" size="sm" variant="outline" disabled={i === forms.length - 1} onClick={() => setForms((fs) => moveRepo(fs, f.key, 1))} data-testid={`repo-down-${i}`}>
                ↓ {t("repos.order.down")}
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => setForms((fs) => removeRepo(fs, f.key))} data-testid={`repo-remove-${i}`}>
                {t("repos.remove")}
              </Button>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {FIELDS.map(({ field, label, hint, wide }) => (
                <div key={field} className={wide ? "space-y-1 sm:col-span-2" : "space-y-1"}>
                  <Label htmlFor={`${f.key}-${field}`}>{t(label)}</Label>
                  <Input id={`${f.key}-${field}`} value={f[field]} onChange={(e) => change(f.key, field, e.target.value)} data-testid={`repo-${field}-${i}`} />
                  {hint && <p className="text-xs text-muted-foreground">{t(hint)}</p>}
                </div>
              ))}
            </div>
          </div>
        ))}
        <p className="text-xs text-muted-foreground" data-testid="repos-order-note">
          {t("repos.order.note")}
        </p>
        {problems.length > 0 && (
          <Alert variant="warning" data-testid="repos-problems">
            <ul className="list-disc pl-5">
              {problems.map((p, n) => (
                <li key={`${p.key}-${n}`}>{t(p.key, p.params)}</li>
              ))}
            </ul>
          </Alert>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" disabled={forms.length >= limit} onClick={() => setForms((fs) => addRepo(fs, main.scmPlugin))} data-testid="repo-add">
            {t("repos.add")}
          </Button>
          <form action={save} className="inline">
            <input type="hidden" name="projectId" value={projectId} />
            <input type="hidden" name="repos" value={JSON.stringify(reposBody(forms))} />
            <Button type="submit" disabled={savePending || problems.length > 0} data-testid="repos-save">
              {t("repos.save")}
            </Button>
          </form>
          <form action={check} className="inline">
            <input type="hidden" name="projectId" value={projectId} />
            <Button type="submit" variant="secondary" disabled={checkPending} data-testid="repos-check">
              {checkPending ? t("repos.check.running") : t("repos.check.button")}
            </Button>
          </form>
        </div>
        <p className="text-xs text-muted-foreground">{t("repos.check.hint")}</p>
        <FormFeedback state={saveState} />
        {checkState?.error && <FormFeedback state={checkState} />}
        {checkState?.repoChecks && (
          <ul className="space-y-1" data-testid="repos-check-results">
            {checkState.repoChecks.map((r) => (
              <CheckResult key={r.id} result={r} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
