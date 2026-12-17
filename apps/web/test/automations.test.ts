import { describe, expect, it } from "vitest";
import { errorKey, formatDuration, inputFromForm, sortFindings, statusClass, triggerFormValue, triggerFromForm, triggerKey } from "@/lib/automations";
import type { AutomationFindingView } from "@/lib/types";

const getter = (values: Record<string, string>) => (k: string) => values[k] ?? "";
const valid = { name: " Audit ", trigger: "weekly", command: " pnpm audit --json ", format: "npm-audit", timeoutMinutes: "15" };

describe("inputFromForm", () => {
  it("baut die Eingabe: Typ audit, getrimmt, ohne enabled", () => {
    const r = inputFromForm(getter(valid));
    expect(r.body).toEqual({ name: "Audit", type: "audit", trigger: { kind: "schedule", every: "weekly" }, command: "pnpm audit --json", format: "npm-audit", timeoutMinutes: 15 });
    expect(r.body).not.toHaveProperty("enabled");
  });
  it("leeres Zeitlimit: Feld fehlt; nach Merge hat kein Intervall", () => {
    const r = inputFromForm(getter({ ...valid, timeoutMinutes: "", trigger: "after-merge" }));
    expect(r.body).toEqual({ name: "Audit", type: "audit", trigger: { kind: "after-merge" }, command: "pnpm audit --json", format: "npm-audit" });
  });
  it.each([
    [{ name: "  " }, "name"],
    [{ command: "" }, "command"],
    [{ trigger: "hourly" }, "trigger"],
    [{ format: "pip" }, "format"],
    [{ timeoutMinutes: "0" }, "timeout"],
    [{ timeoutMinutes: "121" }, "timeout"],
    [{ timeoutMinutes: "1.5" }, "timeout"],
    [{ timeoutMinutes: "abc" }, "timeout"],
  ])("Problem %j → %s", (over, problem) => {
    expect(inputFromForm(getter({ ...valid, ...over })).problem).toBe(problem);
  });
});

describe("Auslöser", () => {
  it("Formularwert ↔ Auslöser ↔ Textschlüssel", () => {
    expect(triggerFromForm("daily")).toEqual({ kind: "schedule", every: "daily" });
    expect(triggerFromForm("x")).toBeUndefined();
    expect(triggerFormValue({ kind: "after-merge" })).toBe("after-merge");
    expect(triggerFormValue({ kind: "schedule", every: "daily" })).toBe("daily");
    expect(triggerKey({ kind: "after-merge" })).toBe("afterMerge");
    expect(triggerKey({ kind: "schedule", every: "weekly" })).toBe("weekly");
  });
});

describe("sortFindings", () => {
  const f = (pkg: string, severity: AutomationFindingView["severity"], advisoryId = "A"): AutomationFindingView => ({ package: pkg, version: "1.0.0", severity, advisoryId });
  it("schwerste zuerst, dann Paket; Eingabe bleibt unverändert", () => {
    const input = [f("b", "low"), f("z", "critical"), f("a", "high"), f("c", "moderate"), f("a", "critical")];
    const copy = [...input];
    expect(sortFindings(input).map((x) => `${x.severity}:${x.package}`)).toEqual(["critical:a", "critical:z", "high:a", "moderate:c", "low:b"]);
    expect(input).toEqual(copy);
  });
  it("unbekannter Schweregrad zuletzt", () => {
    expect(sortFindings([f("a", "weird" as never), f("b", "low")]).map((x) => x.package)).toEqual(["b", "a"]);
  });
});

describe("formatDuration", () => {
  it.each([[850, "850 ms"], [12_000, "12 s"], [185_000, "3 min 5 s"], [120_000, "2 min"], [-1, "–"], [Number.NaN, "–"]])("%s → %s", (ms, out) => {
    expect(formatDuration(ms)).toBe(out);
  });
});

describe("statusClass und errorKey", () => {
  it("nicht ausgeführt sieht anders aus als ok", () => {
    expect(statusClass("not-run")).not.toBe(statusClass("ok"));
    expect(statusClass("error")).not.toBe(statusClass("not-run"));
  });
  it.each([
    [400, "invalid_request", "invalid"],
    [403, "forbidden", "forbidden"],
    [404, "not_found", "notFound"],
    [429, "rate_limited", "rateLimited"],
    [409, "automations_disabled", "projectDisabled"],
    [409, "automation_disabled", "disabled"],
    [409, "automation_running", "running"],
    [409, "automation_name_taken", "nameTaken"],
    [409, "too_many_automations", "tooMany"],
    [409, "other", "conflict"],
    [500, "x", "failed"],
  ])("%s %s → %s", (status, code, key) => {
    expect(errorKey(status, code)).toBe(key);
  });
});
