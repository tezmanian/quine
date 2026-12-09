import type { ReactNode } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { SectionNav, sectionAnchor, type NavSection } from "@/components/section-nav";

/** Zweispaltig: links die Abschnittsnavigation (klebt oben), rechts die Karten. */
export function SettingsLayout({ sections, children }: { sections: NavSection[]; children: ReactNode }) {
  return (
    <div className="grid gap-6 md:grid-cols-[12rem_1fr]" data-testid="settings-layout">
      <div className="md:sticky md:top-4 md:self-start">
        <SectionNav sections={sections} />
      </div>
      <div className="min-w-0 space-y-6">{children}</div>
    </div>
  );
}

/** Karte eines Abschnitts mit Überschrift und Anker. */
export function SectionCard({ id, title, description, children }: { id: string; title: string; description?: string; children: ReactNode }) {
  return (
    <Card id={sectionAnchor(id)} className="scroll-mt-4" data-testid={`settings-${id}`}>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        {description && <CardDescription>{description}</CardDescription>}
      </CardHeader>
      <CardContent className="divide-y">{children}</CardContent>
    </Card>
  );
}
