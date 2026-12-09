import Link from "next/link";
import { cn } from "@/lib/utils";

export interface TabItem {
  id: string;
  label: string;
  href: string;
}

/**
 * Reiter als Links. `role="tab"` sitzt auf dem Umschlag, der Link behält seine Rolle (Tests und Hilfstechnik finden ihn weiter
 * als Link); der aktive Reiter ist unterstrichen (Primärfarbe) und trägt `aria-selected` bzw. am Link `aria-current`.
 */
export function Tabs({ items, current, label, testId }: { items: TabItem[]; current: string; label: string; testId?: string }) {
  return (
    <nav aria-label={label} data-testid={testId}>
      <div role="tablist" className="flex gap-6 border-b text-sm">
        {items.map((item) => {
          const active = item.id === current;
          return (
            <span key={item.id} role="tab" aria-selected={active} className={cn("-mb-px border-b-2", active ? "border-primary" : "border-transparent")}>
              <Link href={item.href} aria-current={active ? "page" : undefined} className={cn("block py-2", active ? "font-medium text-foreground" : "text-muted-foreground hover:text-foreground")}>
                {item.label}
              </Link>
            </span>
          );
        })}
      </div>
    </nav>
  );
}
