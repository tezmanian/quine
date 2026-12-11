import { describe, expect, it } from "vitest";
import { MAX_TEMPLATE_LENGTH, renderTemplate, slugify, validateTemplate } from "../src/template.js";

const vars = { ticket: { id: "248" }, title: "Größe ändern: Über-Straße & mehr 🎉 wörter hier", blank: "" };

describe("slugify", () => {
  it("transliteriert Umlaute und ß", () => {
    expect(slugify("Äpfel Öl Übung Straße")).toBe("aepfel-oel-uebung-strasse");
  });
  it("entfernt Akzente, Sonderzeichen und Emoji", () => {
    expect(slugify("Café résumé!! 🎉 a/b_c")).toBe("cafe-resume-a-b-c");
  });
  it("fasst mehrfache - zusammen und entfernt Ränder", () => {
    expect(slugify("--a---b--")).toBe("a-b");
  });
  it("leere Eingabe", () => {
    expect(slugify("")).toBe("");
    expect(slugify("🎉")).toBe("");
  });
});

describe("renderTemplate", () => {
  it("words, chars, slug", () => {
    expect(renderTemplate("{{ title | words: 2 }}", vars)).toBe("Größe ändern:");
    expect(renderTemplate("{{ title | chars: 5 }}", vars)).toBe("Größe");
    expect(renderTemplate("{{ title | words: 3 | slug }}", vars)).toBe("groesse-aendern-ueber-strasse");
    expect(renderTemplate("{{ blank | words: 3 }}", vars)).toBe("");
  });
  it("eingebaute Filter bleiben nutzbar", () => {
    expect(renderTemplate("{{ 'ABC' | downcase }}-{{ title | truncate: 5 }}", vars)).toBe("abc-Gr...");
  });
  it("unbekannte Variable ⇒ Fehler", () => {
    expect(() => renderTemplate("{{ nope }}", vars)).toThrow(/undefined variable/);
    expect(validateTemplate("{{ ticket.nope }}", vars)).toMatch(/undefined variable/);
  });
  it("unbekannter Filter ⇒ Fehler", () => {
    expect(validateTemplate("{{ title | nofilter }}", vars)).toMatch(/undefined filter/);
  });
  it("Syntaxfehler ⇒ Fehler", () => {
    expect(validateTemplate("{{ title ", vars)).not.toBeNull();
    expect(validateTemplate("{% if %}", vars)).not.toBeNull();
  });
  it("gültig ⇒ null", () => {
    expect(validateTemplate("{{ ticket.id }}-{{ title | words: 10 }}", vars)).toBeNull();
  });
  it("include/render/layout sind nicht möglich", () => {
    for (const t of ["{% include 'x' %}", "{% render 'x' %}", "{% layout 'x' %}"]) expect(validateTemplate(t, vars)).not.toBeNull();
  });
  it("Längengrenzen", () => {
    expect(validateTemplate("a".repeat(MAX_TEMPLATE_LENGTH + 1), vars)).toMatch(/höchstens/);
    expect(validateTemplate("{{ 'abcdefghij' | append: 'abcdefghij' | append: 'x' | prepend: 'y' }}".repeat(1), vars)).toBeNull();
    const big = "{% for i in (1..100000) %}x{% endfor %}";
    expect(validateTemplate(big, vars)).not.toBeNull();
  });
});
