import { describe, expect, it } from "vitest";
import { buildBranchName, checkRefFormat, SAMPLE_BRANCH_VARS, type BranchVars } from "../src/branch-name.js";

const vars: BranchVars = { ...SAMPLE_BRANCH_VARS, title: "Größe ändern" };
const taskId = "T_01Abc-DEF";

describe("buildBranchName", () => {
  it("Standard-Vorlage ergibt quine/<task-id> unverändert (kein Slug)", () => {
    expect(buildBranchName({ template: "{{ task.id }}", vars, taskId })).toEqual({ name: "quine/T_01Abc-DEF" });
  });
  it("Präfix quine/ und Slug", () => {
    expect(buildBranchName({ template: "{{ ticket.id }}-{{ title | words: 10 }}", vars, taskId }).name).toBe("quine/248-groesse-aendern");
  });
  it("höchstens 60 Zeichen", () => {
    const { name } = buildBranchName({ template: "{{ title }}-{{ title }}-{{ title }}-{{ title }}-{{ title }}-{{ title }}", vars, taskId });
    expect(name.length).toBeLessThanOrEqual(60);
    expect(name.startsWith("quine/")).toBe(true);
    expect(name.endsWith("-")).toBe(false);
  });
  it("Rückfall bei leerem Ergebnis", () => {
    const r = buildBranchName({ template: "{{ kind | slug | slice: 0, 0 }}", vars, taskId });
    expect(r.name).toBe("quine/T_01Abc-DEF");
    expect(r.fallbackReason).toBeTruthy();
  });
  it("Rückfall bei Fehler in der Vorlage", () => {
    const r = buildBranchName({ template: "{{ unbekannt }}", vars, taskId });
    expect(r.name).toBe("quine/T_01Abc-DEF");
    expect(r.fallbackReason).toMatch(/undefined variable/);
  });
  it("Kollision ⇒ kurze Task-ID anhängen, Suffix bleibt beim Kürzen", () => {
    const first = buildBranchName({ template: "{{ ticket.id }}-{{ title }}", vars, taskId: "a" }).name;
    const second = buildBranchName({ template: "{{ ticket.id }}-{{ title }}", vars, taskId: "b1234567890", taken: [first] }).name;
    expect(second).toBe(`${first}-b1234567`);
    const long = "{{ title }}-{{ title }}-{{ title }}-{{ title }}-{{ title }}-{{ title }}";
    const l1 = buildBranchName({ template: long, vars, taskId: "a" }).name;
    const l2 = buildBranchName({ template: long, vars, taskId: "zz99", taken: [l1] }).name;
    expect(l2.length).toBeLessThanOrEqual(60);
    expect(l2.endsWith("-zz99")).toBe(true);
    expect(l2).not.toBe(l1);
  });
});

describe("checkRefFormat", () => {
  it.each([
    ["", "leer"],
    ["quine/a..b", ".."],
    ["quine/a.lock", ".lock"],
    ["quine/a\u0001b", "Steuerzeichen"],
    ["quine/a b", "Leerzeichen"],
    ["quine/a@{b", "@{"],
    ["quine/a~b", "~"],
    ["quine/a:b", ":"],
    ["/quine/a", "führender /"],
    ["quine/a/", "endender /"],
    ["quine/a.", "endender ."],
    ["quine/.a", "führender ."],
  ])("lehnt %j ab (%s)", (name) => {
    expect(checkRefFormat(name)).not.toBeNull();
  });
  it("akzeptiert gültige Namen", () => {
    expect(checkRefFormat("quine/248-foo-bar")).toBeNull();
    expect(checkRefFormat("quine/T_01Abc-DEF")).toBeNull();
  });
});
