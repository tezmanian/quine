"use client";

import { useEffect, useState } from "react";
import { useT } from "@/i18n/provider";
import { cn } from "@/lib/utils";

export interface NavSection {
  id: string;
  title: string;
}

/** Anker-ID der Karte eines Abschnitts */
export const sectionAnchor = (id: string): string => `settings-${id}`;

/** Abschnittsnavigation mit Sprungmarken; der Abschnitt im Sichtfeld wird per IntersectionObserver hervorgehoben. */
export function SectionNav({ sections }: { sections: NavSection[] }) {
  const t = useT();
  const [active, setActive] = useState(sections[0]?.id);
  useEffect(() => {
    const targets = sections.map((s) => document.getElementById(sectionAnchor(s.id))).filter((e): e is HTMLElement => e !== null);
    if (targets.length === 0 || typeof IntersectionObserver === "undefined") return;
    const visible = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) visible.add(e.target.id);
          else visible.delete(e.target.id);
        }
        const first = sections.find((s) => visible.has(sectionAnchor(s.id)));
        if (first) setActive(first.id);
      },
      { rootMargin: "-10% 0px -70% 0px" },
    );
    targets.forEach((t) => observer.observe(t));
    return () => observer.disconnect();
  }, [sections]);
  return (
    <nav aria-label={t("settings.sectionsLabel")} data-testid="section-nav" className="text-sm">
      <ul className="space-y-1">
        {sections.map((s) => (
          <li key={s.id}>
            <a
              href={`#${sectionAnchor(s.id)}`}
              aria-current={active === s.id ? "true" : undefined}
              className={cn("block rounded-md px-3 py-1.5", active === s.id ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground")}
            >
              {s.title}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
