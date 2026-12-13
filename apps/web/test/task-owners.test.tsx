import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { catalogWithFallback } from "@/i18n/messages";
import { TaskOwners } from "@/components/task-owners";
import type { OwnerArea } from "@/lib/types";

const render = (locale: "de" | "en", areas: OwnerArea[] | undefined): string =>
  renderToStaticMarkup(createElement(I18nProvider, { locale, catalog: catalogWithFallback(locale), children: createElement(TaskOwners, { areas }) }));

const areas: OwnerArea[] = [
  { area: "/docs/", files: ["docs/a.md", "docs/b.md"], owners: [{ ref: "alice", kind: "user", userId: "u1", username: "Alice <b>A</b>", canApprove: true, canReview: true }, { ref: "org/core", kind: "team", canApprove: false, canReview: false }] },
  { area: "*", files: ["src/x.ts"], owners: [{ ref: "bob", kind: "user", userId: "u2", username: "Bob", canApprove: false, canReview: false }] },
];

describe("Aufgabenseite: Zuständig je Bereich", () => {
  it("zeigt je Bereich Muster, Dateien und Zuständige (de und en); Fremdes als reiner Text", () => {
    const de = render("de", areas);
    expect(de).toContain("Zuständig");
    expect(de.match(/data-testid="task-owners-area"/g)).toHaveLength(2);
    expect(de).toContain("/docs/");
    expect(de).toContain("2 Dateien");
    expect(de).toContain("1 Datei");
    expect(de).toContain("@org/core");
    expect(de).toContain("Quine-Benutzer: Alice &lt;b&gt;A&lt;/b&gt;");
    expect(de).toContain("ohne Recht im Projekt"); // bob: zugeordnet, aber ohne Rechte
    const en = render("en", areas);
    expect(en).toContain("Owners");
    expect(en).toContain("2 files");
    expect(en).toContain("Quine user: Bob");
  });

  it("ausgeblendet ohne Feld (owners.mode off, ältere Server) und ohne Bereiche", () => {
    expect(render("de", undefined)).toBe("");
    expect(render("de", [])).toBe("");
  });
});
