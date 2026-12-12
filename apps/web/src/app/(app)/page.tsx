import Link from "next/link";
import { redirect } from "next/navigation";
import { getT } from "@/i18n/server";
import { LiveRefresh } from "@/components/live-refresh";
import { CockpitSections } from "@/components/cockpit-sections";
import { CockpitStats } from "@/components/cockpit-stats";
import { getCockpit, listProjects } from "@/lib/api";
import { isQuiet, legacyBoardRedirect } from "@/lib/cockpit";
import { selectedProjectId } from "@/lib/project-select";

export const dynamic = "force-dynamic";

/**
 * Startseite „Cockpit“ (Vorbild: Dagu „Overview“): was dich braucht, was läuft, was als Nächstes kommt, was zuletzt gemergt wurde,
 * Kennzahlen von heute und die Auslastung der Worker. Filter: Projekt über die Auswahl der Seitenleiste (`?project=`), die Daten
 * kommen rechte-gefiltert aus `GET /api/cockpit`. Das Board liegt unter `/board`; alte Adressen mit dessen Filtern (`/?status=…`)
 * leiten dorthin weiter.
 */
export default async function CockpitPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { t } = await getT();
  const raw = await searchParams;
  const param = { get: (name: string): string | null => (Array.isArray(raw[name]) ? ((raw[name] as string[])[0] ?? null) : ((raw[name] as string | undefined) ?? null)) };
  const legacy = legacyBoardRedirect(param);
  if (legacy) redirect(legacy);
  const projects = await listProjects();
  const projectId = selectedProjectId(param, projects);
  const view = await getCockpit(projectId);
  const names = new Map(projects.map((p) => [p.id, p.name]));

  return (
    <div className="space-y-4">
      <LiveRefresh />
      <header className="flex flex-wrap items-baseline gap-x-3">
        <h1 className="text-[26px] font-semibold leading-tight">{t("cockpit.title")}</h1>
        <p className="text-sm text-muted-foreground">{projectId ? (names.get(projectId) ?? "") : t("cockpit.allProjects")}</p>
        <Link href={projectId ? `/board?project=${encodeURIComponent(projectId)}` : "/board"} className="ml-auto text-sm underline" data-testid="cockpit-to-board">
          {t("cockpit.toBoard")}
        </Link>
      </header>
      <CockpitStats view={view} />
      {isQuiet(view) && (
        <p className="text-muted-foreground" data-testid="cockpit-quiet">
          {t("cockpit.quiet")}
        </p>
      )}
      <CockpitSections view={view} names={names} {...(projectId ? { projectId } : {})} />
    </div>
  );
}
