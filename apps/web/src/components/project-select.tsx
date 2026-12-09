"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { NativeSelect } from "@/components/ui/input";
import { useT } from "@/i18n/provider";
import { optionName, projectHref, selectedProjectId, type ProjectOption } from "@/lib/project-select";

/** Projektauswahl: setzt `?project=<id>` (gilt für das Board, andere Seiten ignorieren sie); „Alle Projekte“ entfernt den Parameter. */
export function ProjectSelect({ projects }: { projects: ProjectOption[] }) {
  const t = useT();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const selected = selectedProjectId(params, projects);
  return (
    <div className="space-y-1">
      <label htmlFor="project-select" className="text-xs font-medium text-muted-foreground">
        {t("projectSelect.label")}
      </label>
      <NativeSelect
        id="project-select"
        value={selected ?? ""}
        onChange={(e) => router.replace(projectHref(pathname, params, e.target.value || undefined))}
        data-testid="project-select"
      >
        <option value="">{t("projectSelect.all")}</option>
        {projects.map((p) => (
          <option key={p.id} value={p.id}>
            {optionName(p, t)}
          </option>
        ))}
      </NativeSelect>
    </div>
  );
}
