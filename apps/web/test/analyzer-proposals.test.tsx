import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { catalogWithFallback } from "@/i18n/messages";
import { CurrentUserProvider, type CurrentUser } from "@/components/current-user";
import type { EvidenceView, ProposalView, ProposalsOverview } from "@/lib/types";

const startAnalysis = vi.fn();
const decideProposal = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({ startAnalysis: (...a: unknown[]) => startAnalysis(...a), decideProposal: (...a: unknown[]) => decideProposal(...a) }));

const { analyzeAction, proposalAction } = await import("@/app/actions");
const { AnalyzerProposals } = await import("@/components/analyzer-proposals");

const render = (locale: "de" | "en", user: CurrentUser, child: ReactElement): string =>
  renderToStaticMarkup(createElement(I18nProvider, { locale, catalog: catalogWithFallback(locale), children: createElement(CurrentUserProvider, { user, children: child }) }));
const may: CurrentUser = { actions: { analyzeProject: true, decideProposal: true } };
const viewer: CurrentUser = { actions: { analyzeProject: false, decideProposal: false } };

const E1 = "0a1b2c3d-0000-7000-8000-000000000001";
const evidence: EvidenceView = { id: E1, projectId: "p", claim: "Der Export <b>ignoriert</b> leere Felder", confidence: 0.8, coverage: "", limits: "nur gelesen", createdAt: "2026-12-14T10:00:00Z", kind: "note", deleted: false };
const proposal = (over: Partial<ProposalView> = {}): ProposalView => ({ id: "pr1", runId: "r", title: "Export <script>x</script> prüfen", body: "Text <i>fett</i>", priority: 2, evidenceIds: [E1], status: "proposed", createdAt: "2026-12-14T10:00:00Z", ...over });
const overview = (over: Partial<ProposalsOverview> = {}): ProposalsOverview => ({ enabled: true, running: false, mode: "clean-room", proposals: [proposal()], evidence: [evidence], ...over });
const el = (o: ProposalsOverview): ReactElement => createElement(AnalyzerProposals, { projectId: "p1", overview: o });
const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

describe("AnalyzerProposals", () => {
  it("Liste: Titel, Text, Priorität, zitierte Nachweise; Fremdtext nur als Text", () => {
    const html = render("de", may, el(overview()));
    expect(html).toContain("Analyse-Vorschläge");
    expect(html).toContain("Priorität 2");
    expect(html).toContain("plan-evidence-item");
    expect(html).toContain("0a1b2c3d");
    expect(html).toContain("Vorgeschlagen");
    expect(html).not.toContain("<script>x</script>");
    expect(html).not.toContain("<b>ignoriert</b>");
    expect(html).not.toContain("<i>fett</i>");
  });

  it("Bestätigen und Verwerfen nur für Berechtigte und nur bei proposed", () => {
    expect(render("en", may, el(overview()))).toContain("analyzer-confirm");
    expect(render("en", may, el(overview()))).toContain("analyzer-dismiss");
    expect(render("en", viewer, el(overview()))).not.toContain("analyzer-confirm");
    const done = render("en", may, el(overview({ proposals: [proposal({ status: "confirmed", taskId: "t1" })] })));
    expect(done).not.toContain("analyzer-confirm");
    expect(done).toContain('href="/tasks/t1"');
  });

  it("verworfene Vorschläge erscheinen nicht", () => {
    const html = render("en", may, el(overview({ proposals: [proposal({ status: "dismissed" })] })));
    expect(html).not.toContain("analyzer-proposal-title");
    expect(html).toContain("No proposals.");
  });

  it("Knopf „Analyse starten“ nur bei eingeschalteter Einstellung und mit Recht; während des Laufs gesperrt", () => {
    expect(render("de", may, el(overview()))).toContain("analyzer-start");
    expect(render("de", viewer, el(overview()))).not.toContain("analyzer-start");
    const off = render("de", may, el(overview({ enabled: false })));
    expect(off).not.toContain("analyzer-start");
    expect(off).toContain("analyzer-proposal-title"); // vorhandene Vorschläge bleiben sichtbar
    const running = render("de", may, el(overview({ running: true })));
    expect(running).toContain("analyzer-running");
    expect(running).toMatch(/data-testid="analyzer-start"[^>]*disabled|disabled[^>]*data-testid="analyzer-start"/);
  });

  it("aus und ohne Vorschläge: nichts", () => {
    expect(render("de", may, el(overview({ enabled: false, proposals: [], evidence: [] })))).toBe("");
  });

  it("Aktionen: Start, Bestätigen, Verwerfen rufen die API; unbekannte Aktionen nicht", async () => {
    startAnalysis.mockResolvedValue({});
    decideProposal.mockResolvedValue({});
    expect(await analyzeAction(undefined, form({ projectId: "p1" }))).toMatchObject({ ok: true });
    expect(startAnalysis).toHaveBeenCalledWith("p1");
    expect(await analyzeAction(undefined, form({}))).toMatchObject({ ok: false });
    expect(await proposalAction(undefined, form({ projectId: "p1", proposalId: "pr1", action: "confirm" }))).toMatchObject({ ok: true });
    expect(await proposalAction(undefined, form({ projectId: "p1", proposalId: "pr1", action: "dismiss" }))).toMatchObject({ ok: true });
    expect(decideProposal.mock.calls).toEqual([["p1", "pr1", "confirm"], ["p1", "pr1", "dismiss"]]);
    expect(await proposalAction(undefined, form({ projectId: "p1", proposalId: "pr1", action: "boom" }))).toMatchObject({ ok: false });
    expect(await proposalAction(undefined, form({ projectId: "p1", action: "confirm" }))).toMatchObject({ ok: false });
    expect(decideProposal).toHaveBeenCalledTimes(2);
  });

  it("Fehler des Servers erscheinen als Meldung (z. B. 409)", async () => {
    startAnalysis.mockRejectedValue(new Error("boom"));
    expect(await analyzeAction(undefined, form({ projectId: "p1" }))).toMatchObject({ ok: false });
  });
});
