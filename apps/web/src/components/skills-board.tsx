"use client";

import Link from "next/link";
import { useActionState } from "react";
import { addSkillGitAction, deleteSkillAction, uploadSkillAction, type SkillActionState } from "@/app/actions";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/i18n/provider";
import { formatBytes, shortCommit, type SkillSummary } from "@/lib/skills";
import { FormFeedback } from "./form-feedback";

/** Kennzeichen „enthält Skripte“: Skripte laufen im Agenten, deshalb deutlich */
export function ScriptsBadge({ scripts }: { scripts: boolean }) {
  const t = useT();
  return scripts ? (
    <Badge variant="destructive" data-testid="scripts-badge">
      {t("skills.scripts")}
    </Badge>
  ) : null;
}

export function SkillRow({ skill }: { skill: SkillSummary }) {
  const t = useT();
  return (
    <tr className="border-b align-top" data-testid={`skill-row-${skill.name}`}>
      <td className="p-2 font-mono">
        <Link href={`/admin/skills/${encodeURIComponent(skill.name)}`} className="underline">
          {skill.name}
        </Link>
      </td>
      <td className="p-2">{skill.description}</td>
      <td className="p-2">{skill.source === "git" ? t("skills.source.git") : skill.source === "import" ? t("skills.source.import") : t("skills.source.upload")}</td>
      <td className="p-2 font-mono text-xs">{skill.git ? shortCommit(skill.git.commit) : skill.stand}</td>
      <td className="p-2">
        <ScriptsBadge scripts={skill.scripts} />
      </td>
      <td className="p-2 text-xs">{t("skills.sizeFiles", { files: skill.files, size: formatBytes(skill.bytes) })}</td>
    </tr>
  );
}

export function UploadSkillForm() {
  const t = useT();
  const [state, action, pending] = useActionState<SkillActionState | undefined, FormData>(uploadSkillAction, undefined);
  return (
    <form action={action} className="space-y-3 rounded-md border p-4" data-testid="skill-upload-form">
      <h2 className="text-lg font-medium">{t("skills.upload.title")}</h2>
      <p className="text-sm text-muted-foreground">{t("skills.upload.hint")}</p>
      <div className="space-y-1">
        <Label htmlFor="skill-file">{t("skills.upload.file")}</Label>
        <Input id="skill-file" name="file" type="file" accept=".zip,application/zip" required data-testid="skill-file" />
      </div>
      <Button type="submit" disabled={pending} data-testid="skill-upload">
        {t("skills.upload.submit")}
      </Button>
      <FormFeedback state={state} />
    </form>
  );
}

export function GitSkillForm() {
  const t = useT();
  const [state, action, pending] = useActionState<SkillActionState | undefined, FormData>(addSkillGitAction, undefined);
  return (
    <form action={action} className="space-y-3 rounded-md border p-4" data-testid="skill-git-form">
      <h2 className="text-lg font-medium">{t("skills.git.title")}</h2>
      <p className="text-sm text-muted-foreground">{t("skills.git.hint")}</p>
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1 sm:col-span-3">
          <Label htmlFor="skill-git-url">{t("skills.git.url")}</Label>
          <Input id="skill-git-url" name="url" type="url" required placeholder="https://github.com/org/repo.git" autoComplete="off" data-testid="skill-git-url" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="skill-git-ref">{t("skills.git.ref")}</Label>
          <Input id="skill-git-ref" name="ref" placeholder="main" autoComplete="off" data-testid="skill-git-ref" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="skill-git-subdir">{t("skills.git.subdir")}</Label>
          <Input id="skill-git-subdir" name="subdir" placeholder="skills/mein-skill" autoComplete="off" data-testid="skill-git-subdir" />
        </div>
      </div>
      <Button type="submit" disabled={pending} data-testid="skill-git-add">
        {t("skills.git.submit")}
      </Button>
      <FormFeedback state={state} />
    </form>
  );
}

/** Seite „Skills“: Liste und die beiden Wege, einen Skill hinzuzufügen */
export function SkillsBoard({ skills }: { skills: SkillSummary[] }) {
  const t = useT();
  return (
    <div className="space-y-6" data-testid="skills-board">
      <Alert variant="warning">{t("skills.trust")}</Alert>
      {skills.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="skills-empty">
          {t("skills.empty")}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm" data-testid="skills-table">
            <thead>
              <tr className="border-b">
                {["name", "description", "source", "stand", "scripts", "size"].map((c) => (
                  <th key={c} className="p-2 font-medium">
                    {t(`skills.col.${c}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {skills.map((s) => (
                <SkillRow key={s.name} skill={s} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        <UploadSkillForm />
        <GitSkillForm />
      </div>
    </div>
  );
}

/** Löschen eines Skills oder eines Stands; der Server antwortet 409, solange ein Agent oder ein Lauf ihn braucht */
export function DeleteSkillForm({ name, stand, usedBy }: { name: string; stand?: string; usedBy: string[] }) {
  const t = useT();
  const [state, action, pending] = useActionState<SkillActionState | undefined, FormData>(deleteSkillAction, undefined);
  return (
    <form action={action} className="space-y-2" data-testid={stand ? `delete-stand-${stand}` : "delete-skill"}>
      <input type="hidden" name="name" value={name} />
      {stand && <input type="hidden" name="stand" value={stand} />}
      {!stand && usedBy.length > 0 && (
        <Alert variant="warning" data-testid="delete-usage">
          {t("skills.delete.usedBy", { agents: usedBy.join(", ") })}
        </Alert>
      )}
      <Button type="submit" variant="secondary" size="sm" disabled={pending || (!stand && usedBy.length > 0)}>
        {stand ? t("skills.delete.stand") : t("skills.delete.skill")}
      </Button>
      <FormFeedback state={state} />
    </form>
  );
}
