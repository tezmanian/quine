import { SettingsNav } from "@/components/settings-nav";
import { SkillsBoard } from "@/components/skills-board";
import { Alert } from "@/components/ui/alert";
import { listSkills } from "@/lib/api";
import { getT } from "@/i18n/server";
import { currentUser } from "@/lib/current";
import { can } from "@/lib/permissions";
import { canViewAudit } from "@/lib/audit";

export const dynamic = "force-dynamic";

/** Seite „Skills“ (Entscheidung 0036, Baustein D): Skill-Sammlung, nur mit der UI-Aktion `manageSkills` (admin); der Server prüft trotzdem. */
export default async function SkillsPage() {
  const { t } = await getT();
  const { authState, me } = await currentUser();
  if (!me || !can(me, "manageSkills")) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold">{t("skills.title")}</h1>
        <Alert variant="warning" data-testid="forbidden">
          {authState === "unknown" ? t("skills.unreachable") : t("skills.forbidden")}
        </Alert>
      </div>
    );
  }
  const { skills } = await listSkills();
  return (
    <div className="space-y-6">
      <SettingsNav current="skills" showUsers={authState === "active" && can(me, "manageUsers")} showTransfer={can(me, "transferData")} showAgents={can(me, "configureAgents")} showSkills showSecrets={can(me, "configureMcp")} showAudit={canViewAudit(me)} />
      <h1 className="text-2xl font-semibold">{t("skills.title")}</h1>
      <p className="text-sm text-muted-foreground">{t("skills.intro")}</p>
      <SkillsBoard skills={skills} />
    </div>
  );
}
