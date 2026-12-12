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
  it("Kollision ⇒ letzte 8 Zeichen der Task-ID anhängen, Suffix bleibt beim Kürzen", () => {
    const first = buildBranchName({ template: "{{ ticket.id }}-{{ title }}", vars, taskId: "a" }).name;
    const second = buildBranchName({ template: "{{ ticket.id }}-{{ title }}", vars, taskId: "b1234567890", taken: [first] }).name;
    expect(second).toBe(`${first}-34567890`);
    const long = "{{ title }}-{{ title }}-{{ title }}-{{ title }}-{{ title }}-{{ title }}";
    const l1 = buildBranchName({ template: long, vars, taskId: "a" }).name;
    const l2 = buildBranchName({ template: long, vars, taskId: "zz99", taken: [l1] }).name;
    expect(l2.length).toBeLessThanOrEqual(60);
    expect(l2.endsWith("-zz99")).toBe(true);
    expect(l2).not.toBe(l1);
  });
  const tpl = "{{ title }}";
  const idA = "01a26649-3e17-7790-9f37-8125ef7d4070";
  const idB = "01a26649-4f28-7a01-8b12-0123456789ab";
  const idC = "01a26649-5a39-7b02-9c23-aaaaaaaaaaaa";
  it("UUIDv7 mit gleichem Anfang ⇒ verschiedene Namen", () => {
    const first = buildBranchName({ template: tpl, vars, taskId: idA }).name;
    const second = buildBranchName({ template: tpl, vars, taskId: idB, taken: [first] }).name;
    const third = buildBranchName({ template: tpl, vars, taskId: idC, taken: [first, second] }).name;
    expect(second).toBe(`${first}-456789ab`);
    expect(new Set([first, second, third]).size).toBe(3);
  });
  it("Doppelkollision ⇒ längeres Suffix", () => {
    const first = buildBranchName({ template: tpl, vars, taskId: idA }).name;
    const r = buildBranchName({ template: tpl, vars, taskId: idB, taken: [first, `${first}-456789ab`] });
    expect(r.name).toBe(`${first}-0123456789ab`);
    expect(r.fallbackReason).toBeUndefined();
  });
  it("lange Namen bleiben ≤ 60 Zeichen und behalten das Suffix", () => {
    const long = "{{ title }}-{{ title }}-{{ title }}-{{ title }}-{{ title }}-{{ title }}";
    const first = buildBranchName({ template: long, vars, taskId: idA }).name;
    const second = buildBranchName({ template: long, vars, taskId: idB, taken: [first] }).name;
    const r = buildBranchName({ template: long, vars, taskId: idC, taken: [first, second] });
    expect(r.name.length).toBeLessThanOrEqual(60);
    expect(r.name.endsWith("-aaaaaaaa")).toBe(true);
    expect(r.name).not.toMatch(/--/);
    expect(new Set([first, second, r.name]).size).toBe(3);
  });
  it("Kollision selbst bei voller ID ⇒ Rückfall mit Hinweis", () => {
    const first = buildBranchName({ template: tpl, vars, taskId: idA }).name;
    const full = idB.replace(/-/g, "");
    const taken = [first, `${first}-456789ab`, `${first}-0123456789ab`, `${first}-${full}`];
    const r = buildBranchName({ template: tpl, vars, taskId: idB, taken });
    expect(r.name).toBe(`quine/${idB}`);
    expect(r.fallbackReason).toBe("Branch-Name bereits vergeben");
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
