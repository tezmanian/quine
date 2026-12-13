import Link from "next/link";
import { notFound } from "next/navigation";
import { DeleteSkillForm, ScriptsBadge } from "@/components/skills-board";
import { SettingsNav } from "@/components/settings-nav";
import { SkillUpdate } from "@/components/skill-update-diff";
import { Alert } from "@/components/ui/alert";
import { getSkill, getSkillFiles } from "@/lib/api";
import { getT } from "@/i18n/server";
import { currentUser } from "@/lib/current";
import { can } from "@/lib/permissions";
import { canViewAudit } from "@/lib/audit";
import { ServerError } from "@/lib/server-client";
import { formatBytes, shortCommit } from "@/lib/skills";

export const dynamic = "force-dynamic";

/** Detail eines Skills: Stände, Verwendung, Vorschau von SKILL.md, Update (nur Git-Quelle) und Löschen. */
export default async function SkillPage({ params }: { params: Promise<{ name: string }> }) {
  const { t } = await getT();
  const { name } = await params;
  const { authState, me } = await currentUser();
  if (!me || !can(me, "manageSkills")) {
    return (
      <Alert variant="warning" data-testid="forbidden">
        {t("skills.forbidden")}
      </Alert>
    );
  }
  let skill;
  try {
    skill = await getSkill(name);
  } catch (error) {
    if (error instanceof ServerError && error.status === 404) notFound();
    throw error;
  }
  const files = await getSkillFiles(skill.name, skill.current).catch(() => undefined);
  const current = skill.stands.find((s) => s.stand === skill.current);
  return (
    <div className="space-y-6">
      <SettingsNav current="skills" showUsers={authState === "active" && can(me, "manageUsers")} showTransfer={can(me, "transferData")} showAgents={can(me, "configureAgents")} showSkills showSecrets={can(me, "configureMcp")} showAudit={canViewAudit(me)} />
      <p className="text-sm">
        <Link href="/admin/skills" className="underline">
          ← {t("skills.title")}
        </Link>
      </p>
      <h1 className="flex items-center gap-2 text-2xl font-semibold">
        <span className="font-mono">{skill.name}</span> <ScriptsBadge scripts={skill.scripts} />
      </h1>
      <p className="text-sm">{skill.description}</p>
      {skill.scripts && <Alert variant="destructive" data-testid="scripts-warning">{t("skills.scriptsWarning")}</Alert>}
      <p className="text-sm text-muted-foreground" data-testid="skill-usage">
        {skill.usedBy.length === 0 ? t("skills.usage.none") : t("skills.usage.by", { agents: skill.usedBy.join(", ") })}
      </p>
      {skill.source === "git" && skill.git && <SkillUpdate name={skill.name} currentCommit={skill.git.commit} />}
      <section className="space-y-2" data-testid="skill-stands">
        <h2 className="text-lg font-medium">{t("skills.stands.title")}</h2>
        <ul className="space-y-2 text-sm">
          {skill.stands.map((s) => (
            <li key={s.stand} className="flex flex-wrap items-center gap-3 rounded-md border p-2" data-testid={`stand-${s.stand}`}>
              <span className="font-mono">{s.stand}</span>
              {s.stand === skill.current && <span className="rounded bg-muted px-1 text-xs">{t("skills.stands.current")}</span>}
              {s.git && <span className="font-mono text-xs">{shortCommit(s.git.commit)}</span>}
              <span className="text-xs">{t("skills.sizeFiles", { files: s.files, size: formatBytes(s.bytes) })}</span>
              <span className="text-xs text-muted-foreground">{s.addedAt.slice(0, 10)} · {s.addedBy}</span>
              {s.stand !== skill.current && <DeleteSkillForm name={skill.name} stand={s.stand} usedBy={[]} />}
            </li>
          ))}
        </ul>
        {current?.git && <p className="break-all text-xs text-muted-foreground">{current.git.url}{current.git.subdir ? ` · ${current.git.subdir}` : ""}</p>}
      </section>
      {files && (
        <section className="space-y-2" data-testid="skill-files">
          <h2 className="text-lg font-medium">{t("skills.files.title")}</h2>
          <ul className="font-mono text-xs">
            {files.files.map((f) => (
              <li key={f.path}>
                {f.path} ({formatBytes(f.size)}){f.exec ? ` ${t("skills.files.exec")}` : ""}
              </li>
            ))}
          </ul>
          <pre className="max-h-96 overflow-auto rounded-md border bg-muted p-3 text-xs" data-testid="skill-md">{files.skillMd}</pre>
        </section>
      )}
      <DeleteSkillForm name={skill.name} usedBy={skill.usedBy} />
    </div>
  );
}
