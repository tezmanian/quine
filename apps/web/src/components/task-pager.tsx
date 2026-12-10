import Link from "next/link";
import { getT } from "@/i18n/server";
import type { PageInfo } from "@/lib/archive";

/** Blätterleiste (Zurück, „von–bis von Gesamt“, Weiter); `href` baut die Adresse einer Seite. Testids: `<testId>` und `<testId-ohne-pager>-count`. */
export async function TaskPager({ info, href, testId = "archive" }: { info: PageInfo; href: (page: number) => string; testId?: string }) {
  const { t } = await getT();
  return (
    <nav aria-label={t("ga.archive.pagerAria")} className="flex items-center gap-4 text-sm" data-testid={`${testId}-pager`}>
      {info.prev ? (
        <Link href={href(info.prev)} rel="prev" className="underline">
          {t("ga.archive.prev")}
        </Link>
      ) : (
        <span className="text-muted-foreground">{t("ga.archive.prev")}</span>
      )}
      <span data-testid={`${testId}-count`}>{t("ga.archive.count", { from: info.from, to: info.to, total: info.total, page: info.page, pages: info.pages })}</span>
      {info.next ? (
        <Link href={href(info.next)} rel="next" className="underline">
          {t("ga.archive.next")}
        </Link>
      ) : (
        <span className="text-muted-foreground">{t("ga.archive.next")}</span>
      )}
    </nav>
  );
}
