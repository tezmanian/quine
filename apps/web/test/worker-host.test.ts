import { describe, expect, it } from "vitest";
import { ctxDe, ctxEn } from "./helpers/i18n";
import { DISK_WARN_PERCENT, lowDiskLabels, workerHostInfo } from "@/lib/worker-host";
import type { WorkerSettingsReport } from "@/lib/types";

const GB = 1024 ** 3;
const disk = (docker: number, data = 50): NonNullable<WorkerSettingsReport["disk"]> => ({
  entries: [
    { label: "docker", freeBytes: docker * GB, totalBytes: 100 * GB, freePercent: docker },
    { label: "data", freeBytes: data * GB, totalBytes: 100 * GB, freePercent: data },
  ],
  accepting: true,
  minFreePercent: 0,
});

describe("workerHostInfo", () => {
  it("formatiert CPU, RAM und Container", () => {
    const info = workerHostInfo(ctxDe, { host: { cpuPercent: 12.34, memTotalBytes: 8 * GB, memFreeBytes: 2 * GB, containers: 3 } });
    expect(info.known).toBe(true);
    expect(info.lines).toEqual(["CPU: 12,3 %", "RAM: 2 GB frei von 8 GB (25 %)", "3 Container"]);
    expect(workerHostInfo(ctxEn, { host: { containers: 1 } }).lines).toEqual(["1 container"]);
  });

  it("unbekannte Werte: ältere Worker ohne host, einzelne Felder fehlen, RAM ohne Gesamtmenge", () => {
    expect(workerHostInfo(ctxDe, {})).toMatchObject({ known: false, lines: [], warning: undefined });
    expect(workerHostInfo(ctxDe, { host: {} }).known).toBe(false);
    expect(workerHostInfo(ctxDe, { host: { memFreeBytes: 5 } }).lines).toEqual([]);
    expect(workerHostInfo(ctxDe, { host: { memTotalBytes: 0, memFreeBytes: 0 } }).lines).toEqual([]);
  });

  it("warnt bei weniger als 10 % freier Platte, nennt die Orte und die feste Grenze", () => {
    const info = workerHostInfo(ctxDe, { disk: disk(9.9) });
    expect(info.lowDisk).toEqual(["docker"]);
    expect(info.warning).toContain("Docker-Datenordner");
    expect(info.warning).toContain("10 %");
    expect(info.warning).toContain("QUINE_MIN_FREE_PERCENT");
    expect(workerHostInfo(ctxEn, { disk: disk(5, 3) }).lowDisk).toEqual(["docker", "data"]);
  });

  it("Grenzfall: genau 10 % warnt nicht", () => {
    expect(DISK_WARN_PERCENT).toBe(10);
    expect(lowDiskLabels(disk(10))).toEqual([]);
    expect(workerHostInfo(ctxDe, { disk: disk(10) }).warning).toBeUndefined();
  });

  it("ohne Platzmeldung oder mit unbrauchbarem Wert keine Warnung; fremde Labels nie im Klartext", () => {
    expect(lowDiskLabels(undefined)).toEqual([]);
    expect(lowDiskLabels({ entries: [{ label: "docker", freeBytes: 0, totalBytes: 0, freePercent: Number.NaN }], accepting: true })).toEqual([]);
    const info = workerHostInfo(ctxDe, { disk: { entries: [{ label: "/etc/passwd", freeBytes: 1, totalBytes: 100, freePercent: 1 }], accepting: true } });
    expect(info.warning).toContain("Speicher");
    expect(info.warning).not.toContain("/etc/passwd");
  });
});
