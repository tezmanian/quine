import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createFormat } from "@/i18n/format";

vi.mock("@/i18n/server", async () => {
  const { tDe: t } = await import("./helpers/i18n");
  return { getT: async () => ({ t, format: createFormat("de", "UTC") }) };
});

const { FlakyTestsCard } = await import("@/components/flaky-tests");
const html = async (entries: Parameters<typeof FlakyTestsCard>[0]["entries"]): Promise<string> => renderToStaticMarkup((await FlakyTestsCard({ entries })) as never);

describe("Bekannte Wackler", () => {
  it("zeigt Name, erstes und letztes Auftreten und Zähler", async () => {
    const out = await html([
      { name: "test (apps/server)", firstSeen: "2026-12-01T10:00:00Z", lastSeen: "2026-12-10T10:00:00Z", count: 3 },
      { name: "e2e", firstSeen: "2026-12-05T10:00:00Z", lastSeen: "2026-12-05T10:00:00Z", count: 1 },
    ]);
    expect(out.match(/data-testid="flaky-row"/g)).toHaveLength(2);
    expect(out).toContain("test (apps/server)");
    expect(out).toContain("Bekannte Wackler");
    expect(out).toContain("Erstes Auftreten");
    expect(out).toMatch(/>3<\/td>/);
    expect(out).not.toContain("flaky-empty");
  });
  it("leere Liste und Ladefehler", async () => {
    expect(await html([])).toContain("flaky-empty");
    expect(await html(undefined)).toContain("flaky-error");
  });
  it("Name wird als Text ausgegeben, nicht als HTML", async () => {
    expect(await html([{ name: "<img src=x>", firstSeen: "2026-12-01T10:00:00Z", lastSeen: "2026-12-01T10:00:00Z", count: 1 }])).not.toContain("<img");
  });
});
