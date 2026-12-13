"use client";

import { Badge } from "@/components/ui/badge";
import { useT } from "@/i18n/provider";
import { safeLink } from "@/lib/auto-merge";
import { groupSummary, type Tri } from "@/lib/repos";
import type { PrGroupMember, PrGroupStatus } from "@/lib/types";

const tone = (tri: Tri): "secondary" | "destructive" | "outline" => (tri === "failed" ? "destructive" : tri === "passed" ? "secondary" : "outline");

/**
 * Pull Requests einer Aufgabe mit mehreren Repos (Entscheidung 0039, Baustein C): je PR Repo, Nummer mit Link, CI, Review und Merge in
 * der Reihenfolge des Merges, darüber der Status der Gruppe (bei `stopped` mit Grund). Fehlende Angaben des Servers stehen als
 * „Unbekannt“ und nie als grün. Ohne Gruppe (ein Repo, älterer Server) erscheint nichts.
 */
export function PrGroup({ group, status, reason }: { group: PrGroupMember[] | undefined; status?: PrGroupStatus | undefined; reason?: string | undefined }) {
  const t = useT();
  if (!group || group.length === 0) return null;
  const summary = groupSummary(group, status);
  const members = [...group].sort((a, b) => (a.mergeOrder ?? 0) - (b.mergeOrder ?? 0) || Number(b.main === true) - Number(a.main === true));
  return (
    <section className="space-y-2" data-testid="pr-group" data-status={status ?? ""} data-state={summary.state}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">{t("repos.group.title")}</h3>
        {status && (
          <Badge variant={status === "stopped" ? "destructive" : "secondary"} data-testid="pr-group-status">
            {t(`repos.group.status.${status}`)}
          </Badge>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t("repos.group.intro")}</p>
      {status === "stopped" && reason && (
        <p className="text-sm text-red-700" role="alert" data-testid="pr-group-reason">
          {t("repos.group.reason", { reason })}
        </p>
      )}
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b text-left">
            <th className="py-1 pr-3">{t("repos.group.column.order")}</th>
            <th className="py-1 pr-3">{t("repos.group.column.repo")}</th>
            <th className="py-1 pr-3">{t("repos.group.column.pr")}</th>
            <th className="py-1 pr-3">{t("repos.group.column.ci")}</th>
            <th className="py-1 pr-3">{t("repos.group.column.review")}</th>
            <th className="py-1">{t("repos.group.column.merge")}</th>
          </tr>
        </thead>
        <tbody>
          {members.map((m, i) => {
            const link = safeLink(m.url);
            const ci: Tri = m.ci ?? "unknown";
            return (
              <tr key={`${m.repo}-${m.number}`} className="border-b" data-testid={`pr-group-row-${m.repo}`}>
                <td className="py-1 pr-3">{i + 1}</td>
                <td className="py-1 pr-3">
                  {m.repo}
                  {m.main && <span className="ml-1 text-xs text-muted-foreground">({t("repos.group.main")})</span>}
                </td>
                <td className="py-1 pr-3">
                  {link ? (
                    <a href={link} target="_blank" rel="noreferrer" className="underline">
                      #{m.number}
                    </a>
                  ) : (
                    <span>#{m.number}</span>
                  )}
                </td>
                <td className="py-1 pr-3" data-testid={`pr-group-ci-${m.repo}`} data-value={ci}>
                  <Badge variant={tone(ci)}>{t(`repos.group.ci.${ci}`)}</Badge>
                </td>
                <td className="py-1 pr-3" data-testid={`pr-group-review-${m.repo}`} data-value={m.review ?? "unknown"}>
                  {t(`repos.group.review.${m.review ?? "unknown"}`)}
                </td>
                <td className="py-1" data-testid={`pr-group-merge-${m.repo}`} data-value={m.merged ? "yes" : "no"}>
                  <Badge variant={m.merged ? "secondary" : "outline"}>{t(m.merged ? "repos.group.merged.yes" : "repos.group.merged.no")}</Badge>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {(summary.ci === "unknown" || summary.review === "unknown") && <p className="text-xs text-muted-foreground">{t("repos.group.unknownNote")}</p>}
    </section>
  );
}
