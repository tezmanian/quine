import { describe, expect, it } from "vitest";
import type { WaitReason } from "@/lib/types";
import { waitReasonText } from "@/lib/wait-reason";
import { ctxDe, ctxEn } from "./helpers/i18n";

const REASONS: WaitReason[] = [
  { code: "paused-project", params: {} },
  { code: "paused-task", params: {} },
  { code: "worker-not-assigned", params: { allowed: ["stark", "klein"] } },
  { code: "project-limit", params: { max: 2, running: 2 } },
  { code: "agent-limit", params: {} },
  { code: "agent-limit", params: { until: "2026-12-11T12:00:00Z" } },
  { code: "dependency-open", params: { dependencies: [{ id: "abcdef123456", title: "Erst das", status: "running" }, { id: "xyz", title: "", status: "queued" }] } },
  { code: "external-blocker", params: { blockers: ["#7"] } },
  { code: "outside-hours", params: { scope: "plan" } },
  { code: "outside-hours", params: { scope: "build", next: "2026-12-14T07:00:00Z" } },
  { code: "no-worker", params: {} },
  { code: "slots-busy", params: { workers: [{ workerId: "w1", capacity: 1, busyWith: [{ taskId: "t9", runId: "r", kind: "build" }] }] } },
  { code: "slots-busy", params: { workers: [{ workerId: "w1", capacity: 2, busyWith: [{ taskId: "t9", runId: "r", kind: "plan" }] }], reserved: 1 } },
  { code: "behind-priority", params: { count: 4, ahead: [{ taskId: "t1", title: "Konflikt lösen", priority: 3, prWork: true }, { taskId: "t2", title: "", priority: 0, prWork: false }] } },
];

describe("waitReasonText", () => {
  it("übersetzt jeden Code in de und en, ohne offene Platzhalter oder Schlüssel", () => {
    for (const reason of REASONS) {
      for (const ctx of [ctxDe, ctxEn]) {
        const text = waitReasonText(ctx, reason, (id) => (id === "t9" ? "Andere Aufgabe" : undefined));
        expect(text, reason.code).not.toMatch(/\{\w+\}|^queue\./);
        expect(text.length).toBeGreaterThan(5);
      }
    }
  });

  it("Parameter stehen im Text", () => {
    expect(waitReasonText(ctxDe, REASONS[2] as WaitReason)).toContain("stark, klein");
    expect(waitReasonText(ctxDe, REASONS[3] as WaitReason)).toContain("2 von 2");
    expect(waitReasonText(ctxEn, REASONS[3] as WaitReason)).toContain("2 of 2");
    expect(waitReasonText(ctxDe, REASONS[5] as WaitReason)).toContain("11.12.26, 12:00");
    expect(waitReasonText(ctxDe, REASONS[6] as WaitReason)).toContain("Erst das, xyz");
    expect(waitReasonText(ctxDe, REASONS[7] as WaitReason)).toContain("#7");
    expect(waitReasonText(ctxDe, REASONS[11] as WaitReason, () => "Andere Aufgabe")).toBe("Alle Plätze belegt: w1 (baut Andere Aufgabe).");
    expect(waitReasonText(ctxEn, REASONS[11] as WaitReason, () => "Other")).toBe("All slots busy: w1 (building Other).");
    expect(waitReasonText(ctxDe, REASONS[12] as WaitReason)).toContain("reserviert");
    expect(waitReasonText(ctxDe, REASONS[13] as WaitReason)).toBe("Wartet hinter 4 Aufgabe(n) mit Vorrang: Konflikt lösen (Nacharbeit), t2 (Prio 0) ….");
    expect(waitReasonText(ctxDe, REASONS[8] as WaitReason)).toBe("Außerhalb der Betriebszeit (Planung).");
    expect(waitReasonText(ctxDe, REASONS[9] as WaitReason)).toContain("nächstes Fenster 14.12.26, 07:00");
    expect(waitReasonText(ctxEn, REASONS[9] as WaitReason)).toContain("next window");
  });

  it("unbekannter Code eines neueren Servers: Text mit dem Code, kein Absturz", () => {
    expect(waitReasonText(ctxDe, { code: "neu", params: {} } as unknown as WaitReason)).toContain("neu");
  });
});
