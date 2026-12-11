import { describe, expect, it } from "vitest";
import { ctxDe, ctxEn, tDe } from "./helpers/i18n";
import { diskNeedsYou, formatBytes, workerDiskInfo } from "@/lib/worker-disk";
import type { WorkerSettingsReport } from "@/lib/types";

const GB = 1024 ** 3;
const disk = (accepting: boolean): NonNullable<WorkerSettingsReport["disk"]> => ({
  entries: [
    { label: "docker", freeBytes: 5 * GB, totalBytes: 100 * GB, freePercent: 5 },
    { label: "data", freeBytes: 50 * GB, totalBytes: 100 * GB, freePercent: 50 },
    { label: "/etc/passwd", freeBytes: 1, totalBytes: 2, freePercent: 50 },
  ],
  accepting,
  minFreePercent: 10,
});

describe("formatBytes", () => {
  it("wählt die Einheit", () => {
    expect(formatBytes(ctxEn.format, 512)).toBe("512 B");
    expect(formatBytes(ctxEn.format, 5 * GB)).toBe("5 GB");
    expect(formatBytes(ctxDe.format, 1.5 * 1024 ** 2)).toBe("1,5 MB");
  });
});

describe("workerDiskInfo", () => {
  it("ältere Worker ohne Meldung: unbekannt, keine Warnung", () => {
    expect(workerDiskInfo(ctxDe, {})).toMatchObject({ known: false, lowSpace: false, lines: [], warning: undefined, cleanup: undefined });
  });

  it("zeigt Orte, Warnung bei zu wenig Platz, Zähler; unbekannte Labels nie im Klartext", () => {
    const info = workerDiskInfo(ctxDe, { disk: disk(false), sandboxCleanup: { removedTotal: 3, failedTotal: 1, lastSweepAt: "2026-12-11T10:00:00.000Z" } });
    expect(info.lowSpace).toBe(true);
    expect(info.warning).toContain("Zu wenig freier Platz");
    expect(info.lines[0]).toBe("Docker-Datenordner: 5 GB frei von 100 GB (5 %)");
    expect(info.lines[2]).toMatch(/^Speicher:/);
    expect(info.lines.join()).not.toContain("passwd");
    expect(info.cleanup).toContain("3 entfernt, 1 fehlgeschlagen");
  });

  it("genug Platz: keine Warnung", () => {
    expect(workerDiskInfo(ctxEn, { disk: disk(true) })).toMatchObject({ known: true, lowSpace: false, warning: undefined });
  });
});

describe("diskNeedsYou", () => {
  it("nur erreichbare Worker, die keine Jobs annehmen", () => {
    const workers = [
      { workerId: "a", reachable: true, disk: disk(false) },
      { workerId: "b", reachable: true, disk: disk(true) },
      { workerId: "c", reachable: false, disk: disk(false) },
      { workerId: "d", reachable: true },
    ];
    expect(diskNeedsYou(tDe, workers)).toEqual([{ key: "disk", text: "Worker a: zu wenig freier Platz", href: "/workers" }]);
  });
});
