import { describe, expect, it } from "vitest";
import type { TaskStatus } from "@quine/plugin-sdk";
import { GROUP_CHIP, GROUP_COLOR, STATUS_LABELS, contrastRatio, statusChip, statusColor, statusGroup } from "@/lib/status";

const ALL = Object.keys(STATUS_LABELS) as TaskStatus[];

describe("Status → Farbe", () => {
  it("jeder Status hat Punktfarbe und Chip-Paar", () => {
    for (const status of ALL) {
      expect(statusColor(status)).toMatch(/^#[0-9A-F]{6}$/);
      expect(statusChip(status).background).toMatch(/^#[0-9A-F]{6}$/);
      expect(statusChip(status).color).toMatch(/^#[0-9A-F]{6}$/);
    }
  });

  it("vorgegebene Hex-Werte", () => {
    expect(GROUP_COLOR).toMatchObject({ plan: "#A1A1AA", wait: "#D97706", run: "#2563EB", review: "#7C3AED", done: "#16A34A", error: "#B91C1C" });
    expect(GROUP_CHIP.plan).toEqual({ background: "#F4F4F5", color: "#3F3F46" });
    expect(GROUP_CHIP.wait).toEqual({ background: "#FEF3C7", color: "#92400E" });
    expect(GROUP_CHIP.run).toEqual({ background: "#DBEAFE", color: "#1E40AF" });
    expect(GROUP_CHIP.review).toEqual({ background: "#EDE9FE", color: "#5B21B6" });
    expect(GROUP_CHIP.done).toEqual({ background: "#DCFCE7", color: "#166534" });
    expect(GROUP_CHIP.prio0).toEqual({ background: "#FFEDD5", color: "#9A3412" });
  });

  it("Zuordnung der Zustände", () => {
    expect(statusGroup("planning")).toBe("plan");
    expect(statusGroup("awaiting-approval")).toBe("wait");
    expect(statusGroup("running")).toBe("run");
    expect(statusGroup("in-review")).toBe("review");
    expect(statusGroup("done")).toBe("done");
    expect(statusGroup("failed")).toBe("error");
  });

  it("unbekannter Status fällt auf Plan zurück", () => {
    expect(statusGroup("gibt-es-nicht")).toBe("plan");
    expect(statusColor("gibt-es-nicht")).toBe("#A1A1AA");
    expect(statusChip("")).toEqual(GROUP_CHIP.plan);
  });

  it("Chip-Paare haben mindestens 4,5:1 Kontrast", () => {
    for (const [group, chip] of Object.entries(GROUP_CHIP)) {
      expect(contrastRatio(chip.background, chip.color), group).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("gedämpfter Text auf dem Seitenhintergrund erreicht AA", () => {
    expect(contrastRatio("#F4F4F5", "#52525B")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#1D4ED8", "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
  });
});
