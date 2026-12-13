"use client";

import { useT } from "@/i18n/provider";
import type { OwnerArea } from "@/lib/types";

/** „Zuständig“ je betroffenem Bereich (CODEOWNERS, `owners.mode` ≠ off); alles Fremde steht als reiner Text. Ohne Bereiche nichts. */
export function TaskOwners({ areas }: { areas: readonly OwnerArea[] | undefined }) {
  const t = useT();
  if (!areas || areas.length === 0) return null;
  return (
    <section className="space-y-2" aria-label={t("taskOwners.title")} data-testid="task-owners">
      <h2 className="text-sm font-semibold">{t("taskOwners.title")}</h2>
      <ul className="space-y-1 text-sm">
        {areas.map((a) => (
          <li key={a.area} data-testid="task-owners-area">
            <code className="break-all rounded bg-muted px-1 text-xs">{a.area}</code>
            <span className="text-muted-foreground"> · {t("taskOwners.files", { count: a.files.length })}: </span>
            {a.owners.map((o, i) => (
              <span key={`${o.kind}:${o.ref}`} data-testid="task-owners-owner">
                {i > 0 ? ", " : ""}
                {o.kind === "team" ? `@${o.ref}` : o.ref}
                {o.username !== undefined && <span className="text-muted-foreground"> ({t("taskOwners.user", { name: o.username })})</span>}
                {o.userId !== undefined && !o.canApprove && !o.canReview && <span className="text-muted-foreground"> – {t("taskOwners.noRights")}</span>}
              </span>
            ))}
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">{t("taskOwners.hint")}</p>
    </section>
  );
}
