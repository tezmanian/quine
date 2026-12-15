import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import { LiveLog } from "@/components/live-log";
import type { AgentEvent } from "@quine/plugin-sdk";

const render = (locale: "de" | "en", lines: { runId: string; at: string; seq: number; event: AgentEvent }[]): string =>
  renderToStaticMarkup(
    createElement(I18nProvider, {
      locale,
      catalog: getCatalog(locale),
      timeZone: "UTC",
      children: createElement(LiveLog, { taskId: "t1", runs: [{ id: "r1", phase: "build", status: "succeeded" }], log: { lines, truncated: [], loading: false } }),
    }),
  );
const held = { runId: "r1", at: "2026-12-09T10:00:00.000Z", seq: 1, event: { type: "message", text: "CI-Dateien zurückgehalten: .github/workflows/<ci>.yml. Der Vorschlag steht im Pull Request bzw. am Ticket; ein Mensch übernimmt ihn." } as AgentEvent };

describe("LiveLog: CI-Dateien zurückgehalten", () => {
  it("zeigt Hinweisblock mit Dateien und Verweis auf den Vorschlag; Dateinamen bleiben Text", () => {
    const html = render("de", [held]);
    expect(html).toContain('data-testid="ci-held-build"');
    expect(html).toContain("CI-Dateien zurückgehalten");
    expect(html).toContain(".github/workflows/&lt;ci&gt;.yml");
    expect(html).toContain("Pull-Request-Text");
    expect(html).not.toContain("<ci>");
  });

  it("englischer Text, kein Block ohne Meldung", () => {
    expect(render("en", [held])).toContain("CI files withheld");
    expect(render("de", [{ ...held, event: { type: "message", text: "hallo" } }])).not.toContain("ci-held-build");
  });
});
