import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@quine/plugin-sdk";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import { LiveLog } from "@/components/live-log";
import { agentLabel } from "@/lib/run-agent";
import { tDe, tEn } from "./helpers/i18n";

const render = (locale: "de" | "en", el: ReactElement): string => renderToStaticMarkup(createElement(I18nProvider, { locale, catalog: getCatalog(locale), timeZone: "UTC", children: el }));

describe("agentLabel: Modell und Aufwand je Lauf", () => {
  it("beide Angaben", () => {
    expect(agentLabel({ model: "opus", effort: "high" }, tDe)).toBe("Modell: opus · Aufwand: high");
    expect(agentLabel({ model: "opus", effort: "high" }, tEn)).toBe("Model: opus · Effort: high");
  });
  it("eine Angabe fehlt: Standard des Agents", () => {
    expect(agentLabel({ model: "opus" }, tDe)).toBe("Modell: opus · Aufwand: Standard des Agents");
    expect(agentLabel({ effort: "low" }, tEn)).toBe("Model: agent default · Effort: low");
  });
  it("keine Angabe (ältere Läufe): kein Text", () => {
    expect(agentLabel({}, tDe)).toBeUndefined();
    // genutzte Modelle aus der Nutzung (alle), dazu Agent und Aufwand
    expect(agentLabel({ models: ["a", "b"], effort: "high", agentId: "implementer" }, tDe)).toBe("Agent: implementer · Modell: a, b · Aufwand: high");
    expect(agentLabel({ models: ["a"], model: "opus" }, tEn)).toBe("Model: a · Effort: agent default");
  });
});

describe("LiveLog zeigt Modell und Aufwand je Lauf", () => {
  const event: AgentEvent = { type: "message", text: "Modell: opus · Aufwand: high" };
  const lines = [{ runId: "r1", at: "2026-12-09T10:00:00.000Z", seq: 1, event }];
  const show = (locale: "de" | "en", runs: { id: string; phase: string; status: string; model?: string; effort?: string }[]) =>
    render(locale, createElement(LiveLog, { taskId: "t1", runs, log: { lines, truncated: [], loading: false } }));

  it("Abzeichen mit Modell und Aufwand in beiden Sprachen", () => {
    const run = { id: "r1", phase: "plan", status: "succeeded", model: "opus", effort: "high" };
    const de = show("de", [run]);
    expect(de).toContain('data-testid="run-agent-plan"');
    expect(de).toContain("Modell: opus · Aufwand: high");
    expect(show("en", [run])).toContain("Model: opus · Effort: high");
  });

  it("zwei Läufe: jeder zeigt seine Werte; ohne Angabe kein Abzeichen", () => {
    const html = show("de", [
      { id: "r1", phase: "plan", status: "succeeded", model: "opus" },
      { id: "r2", phase: "build", status: "running", effort: "low" },
      { id: "r3", phase: "review", status: "running" },
    ]);
    expect(html).toContain("Modell: opus · Aufwand: Standard des Agents");
    expect(html).toContain("Modell: Standard des Agents · Aufwand: low");
    expect(html).not.toContain('data-testid="run-agent-review"');
  });
});
