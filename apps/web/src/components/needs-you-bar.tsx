import Link from "next/link";
import { getT } from "@/i18n/server";
import type { NeedsYouEntry } from "@/lib/board-filter";

/** Gelbe Leiste „Braucht dich“; nur sichtbar, wenn es etwas gibt. */
export async function NeedsYouBar({ entries }: { entries: readonly NeedsYouEntry[] }) {
  if (entries.length === 0) return null;
  const { t } = await getT();
  return (
    <div role="status" data-testid="needs-you" className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border px-3 py-2 text-sm" style={{ backgroundColor: "#FFFBEB", borderColor: "#FDE68A", color: "#78350F" }}>
      <span className="font-semibold">{t("board.needsYou")}</span>
      {entries.map((e) => (
        <Link key={e.key} href={e.href} className="underline" data-testid={`needs-${e.key}`}>
          {e.text}
        </Link>
      ))}
    </div>
  );
}
