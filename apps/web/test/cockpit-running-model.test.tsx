import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { getCatalog, referenceCatalog } from "@/i18n/messages";
import { createT } from "@/i18n/translate";
import { createFormat } from "@/i18n/format";
import type { CockpitView } from "@/lib/types";

vi.mock("@/i18n/server", () => ({ getT: async () => ({ t: createT("de", getCatalog("de"), referenceCatalog), format: createFormat("de", "UTC"), locale: "de" }) }));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: unknown }) => <a href={href} {...rest}>{children as never}</a> }));

const { CockpitSections } = await import("@/components/cockpit-sections");

const empty = { items: [], total: 0 };
const ref = (id: string) => ({ taskId: id, projectId: "p", title: id, source: { kind: "chat" as const } });
const view = (): CockpitView => ({
  generatedAt: "2026-12-11T12:00:00Z",
  timeZone: "UTC",
  todaySince: "2026-12-11T00:00:00Z",
  needsYou: empty,
  running: { items: [{ ...ref("a"), agent: "Dev", models: ["claude-sonnet-5-5", "claude-haiku-5-5"] }, { ...ref("b"), agent: "Dev" }], total: 2 },
  next: empty,
  recentlyMerged: empty,
  today: { merged: 0, failed: 0, apiCost: { costUsd: 0, runs: 0, incomplete: false } },
  workers: { slots: 0, busy: 0, reachable: 0, total: 0 },
});

describe("Cockpit „Läuft“: Modell", () => {
  it("zeigt Modelle je Job, sonst „Standard der CLI“", async () => {
    const html = renderToStaticMarkup(await CockpitSections({ view: view(), names: new Map() }));
    const models = [...html.matchAll(/data-testid="cockpit-run-model">([^<]*)</g)].map((m) => m[1]);
    expect(models).toHaveLength(2);
    expect(models[0]).toContain("claude-sonnet-5-5");
    expect(models[0]).toContain("claude-haiku-5-5");
    expect(models[1]).toContain("Standard der CLI");
  });
});
