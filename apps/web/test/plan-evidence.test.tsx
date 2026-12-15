// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PlanEvidence, WithMarkers } from "@/components/plan-evidence";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import { evidenceAnchor, hasFile, resolveShort, splitMarkers, stateOf } from "@/lib/plan-evidence";
import type { EvidenceView } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const A = "0a1b2c3d-0000-7000-8000-000000000001";
const B = "ffffffff-0000-7000-8000-000000000002";
const view = (id: string, over: Partial<EvidenceView> = {}): EvidenceView => ({ id, projectId: "p", claim: "Die Route existiert", confidence: 0.84, coverage: "", limits: "nur Backend", createdAt: "2026-12-14T10:00:00Z", kind: "note", deleted: false, ...over });

describe("Marker in Plantexten (rein)", () => {
  it("zerlegt Text und Marker; Kurz-ID klein, fremde Muster bleiben Text", () => {
    expect(splitMarkers("a [E:0A1B2C3D] b [E:xyz] c")).toEqual([
      { kind: "text", text: "a " },
      { kind: "marker", text: "[E:0A1B2C3D]", short: "0a1b2c3d" },
      { kind: "text", text: " b [E:xyz] c" },
    ]);
    expect(splitMarkers("ohne")).toEqual([{ kind: "text", text: "ohne" }]);
  });
  it("löst nur eindeutige Kurz-IDs auf", () => {
    expect(resolveShort("0a1b2c3d", [A, B])).toBe(A);
    expect(resolveShort("0a1b2c3d", [A, "0a1b2c3d-0000-7000-8000-000000000009"])).toBeUndefined();
    expect(resolveShort("12345678", [A])).toBeUndefined();
  });
  it("Zustand und Datei", () => {
    expect(stateOf(view(A))).toBe("present");
    expect(stateOf(view(A, { deleted: true }))).toBe("deleted");
    expect(stateOf(null)).toBe("unknown");
    expect(stateOf(undefined)).toBe("unknown");
    expect(hasFile(view(A))).toBe(false);
    expect(hasFile(view(A, { kind: "run", ref: { file: { name: "a.log", sha256: "x", bytes: 1 } } }))).toBe(true);
    expect(hasFile(view(A, { kind: "screenshot", ref: {} }))).toBe(true);
    expect(hasFile(view(A, { kind: "run", deleted: true }))).toBe(false);
  });
});

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const show = (node: React.ReactNode, locale: "de" | "en" = "de") => act(() => root.render(<I18nProvider locale={locale} catalog={getCatalog(locale)}>{node}</I18nProvider>));

describe("Komponenten", () => {
  it("Marker wird zum Anker-Link, unbekannte Marker und Fremdtext bleiben reiner Text (kein HTML)", () => {
    show(<p><WithMarkers text={'Tun [E:0a1b2c3d] und [E:99999999] <img src=x onerror=alert(1)>'} ids={[A]} scope="plan1" /></p>);
    const links = host.querySelectorAll("a[data-testid=evidence-marker]");
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe(`#${evidenceAnchor("plan1", A)}`);
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain("[E:99999999] <img src=x onerror=alert(1)>");
  });

  it("zeigt vorhandene, gelöschte und unbekannte Nachweise; Download nur mit Datei", () => {
    const gone = "cccccccc-0000-7000-8000-000000000003";
    show(<PlanEvidence scope="plan1" ids={[A, B, gone]} evidence={{ [A]: view(A, { kind: "run", ref: { file: { name: "a.log", sha256: "x", bytes: 1 } } }), [B]: null, [gone]: view(gone, { deleted: true, claim: "" }) }} />);
    const items = [...host.querySelectorAll("[data-testid=plan-evidence-item]")];
    expect(items.map((i) => i.getAttribute("data-state"))).toEqual(["present", "unknown", "deleted"]);
    expect(items[0]?.id).toBe(evidenceAnchor("plan1", A));
    expect(items[0]?.textContent).toContain("Die Route existiert");
    expect(items[0]?.textContent).toContain("Konfidenz 84 %");
    expect(items[0]?.textContent).toContain("Grenzen: nur Backend");
    expect(items[0]?.querySelector("a[data-testid=evidence-download]")?.getAttribute("href")).toBe(`/api/evidence/${A}/file`);
    expect(items[1]?.textContent).toContain("unbekannt");
    expect(items[2]?.textContent).toContain("gelöscht");
    expect(items[2]?.querySelector("a")).toBeNull();
  });

  it("ohne Zitate: nichts", () => {
    show(<PlanEvidence scope="p" ids={[]} evidence={{}} />);
    expect(host.querySelector("[data-testid=plan-evidence]")).toBeNull();
  });
});
