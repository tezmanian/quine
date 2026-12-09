import { describe, expect, it } from "vitest";
import { tDe } from "./helpers/i18n";
import { fieldsFromSchema, parseFormValues, toInputValue, unknownKeys } from "@/lib/config-form";

const schema = {
  type: "object",
  required: ["timeoutMs"],
  properties: {
    imageVersion: { type: "string", pattern: "^[0-9]+[.][0-9]+[.][0-9]+$", default: "2.1.330", description: "Version im Image" },
    timeoutMs: { type: "integer", minimum: 60000, maximum: 7200000, default: 3600000 },
    ratio: { type: "number", minimum: 0, maximum: 1 },
    verbose: { type: "boolean", default: false },
    mode: { type: "string", enum: ["a", "b"] },
    hosts: { type: "array", items: { type: "string" } },
    ports: { type: "array", items: { type: "integer" } },
    nested: { type: "object", properties: { x: { type: "string" } } },
  },
  additionalProperties: false,
};

describe("fieldsFromSchema", () => {
  const fields = fieldsFromSchema(schema);
  const by = Object.fromEntries(fields.map((f) => [f.key, f]));

  it("liest Art, Pflicht, Standard, Grenzen, Muster und Auswahl; die Reihenfolge bleibt die des Schemas", () => {
    expect(fields.map((f) => f.key)).toEqual(["imageVersion", "timeoutMs", "ratio", "verbose", "mode", "hosts", "ports", "nested"]);
    expect(by["imageVersion"]).toMatchObject({ kind: "string", pattern: "^[0-9]+[.][0-9]+[.][0-9]+$", default: "2.1.330", description: "Version im Image", required: false });
    expect(by["timeoutMs"]).toMatchObject({ kind: "integer", required: true, min: 60000, max: 7200000, default: 3600000 });
    expect(by["ratio"]).toMatchObject({ kind: "number", min: 0, max: 1 });
    expect(by["verbose"]).toMatchObject({ kind: "boolean", default: false });
    expect(by["mode"]).toMatchObject({ kind: "enum", options: ["a", "b"] });
    expect(by["hosts"]).toMatchObject({ kind: "list", itemKind: "string" });
    expect(by["ports"]).toMatchObject({ kind: "list", itemKind: "integer" });
    expect(by["nested"]).toMatchObject({ kind: "json" });
  });

  it("ein Schema ohne Eigenschaften (oder gar keins) ergibt kein Formular", () => {
    expect(fieldsFromSchema(undefined)).toEqual([]);
    expect(fieldsFromSchema({ type: "object" })).toEqual([]);
    expect(fieldsFromSchema({ properties: { x: "kaputt" } })).toEqual([]);
  });

  it("Anzeige der Werte: Listen zeilenweise, JSON formatiert, leer bei fehlendem Wert", () => {
    expect(toInputValue(by["hosts"]!, ["a.test", "b.test"])).toBe("a.test\nb.test");
    expect(toInputValue(by["nested"]!, { x: "1" })).toBe('{\n  "x": "1"\n}');
    expect(toInputValue(by["timeoutMs"]!, 5)).toBe("5");
    expect(toInputValue(by["timeoutMs"]!, undefined)).toBe("");
    expect(toInputValue(by["verbose"]!, true)).toBe("true");
  });
});

describe("parseFormValues", () => {
  const fields = fieldsFromSchema(schema);

  it("macht aus den Texten die Konfiguration; leere optionale Felder entfallen (dann gilt der Standard)", () => {
    const { config, errors } = parseFormValues(fields, {
      imageVersion: "2.2.0",
      timeoutMs: "120000",
      ratio: "",
      verbose: "true",
      mode: "b",
      hosts: "a.test\n\n  b.test  \n",
      ports: "80\n443",
      nested: '{"x":"y"}',
    }, tDe);
    expect(errors).toEqual({});
    expect(config).toEqual({ imageVersion: "2.2.0", timeoutMs: 120000, verbose: true, mode: "b", hosts: ["a.test", "b.test"], ports: [80, 443], nested: { x: "y" } });
  });

  it("Pflichtfeld leer, Zahl ungültig, nicht ganz, zu klein, zu groß, falsches Muster, falsche Auswahl, kaputtes JSON, Liste mit Text", () => {
    const { errors } = parseFormValues(fields, {
      imageVersion: "latest",
      timeoutMs: "",
      ratio: "2",
      mode: "c",
      ports: "80\nacht",
      nested: "{kaputt",
    }, tDe);
    expect(errors).toMatchObject({
      imageVersion: expect.stringContaining("Muster"),
      timeoutMs: "Pflichtfeld",
      ratio: "Höchstens 1",
      mode: expect.stringContaining("angebotenen"),
      ports: expect.stringContaining("Zahl"),
      nested: "Kein gültiges JSON",
    });
    expect(parseFormValues(fields, { timeoutMs: "abc" }, tDe).errors["timeoutMs"]).toBe("Bitte eine Zahl eingeben");
    expect(parseFormValues(fields, { timeoutMs: "1.5" }, tDe).errors["timeoutMs"]).toBe("Bitte eine ganze Zahl eingeben");
    expect(parseFormValues(fields, { timeoutMs: "10" }, tDe).errors["timeoutMs"]).toBe("Mindestens 60000");
    expect(parseFormValues(fields, { timeoutMs: "99999999" }, tDe).errors["timeoutMs"]).toBe("Höchstens 7200000");
  });

  it("Ja/Nein: nur ein gesetztes Häkchen ist wahr; ein Feld ohne Wert und ohne Standard entfällt", () => {
    const bool = fieldsFromSchema({ properties: { a: { type: "boolean" }, b: { type: "boolean", default: true } } });
    expect(parseFormValues(bool, { a: "true", b: "false" }, tDe).config).toEqual({ a: true, b: false });
    expect(parseFormValues(bool, {}, tDe).config).toEqual({ b: false });
  });

  it("Zeichenketten behalten ihre Leerzeichen (z. B. ein Präfix), Zahlen und Listen werden getrimmt", () => {
    const f = fieldsFromSchema({ properties: { prefix: { type: "string" }, n: { type: "integer" } } });
    expect(parseFormValues(f, { prefix: " x ", n: " 5 " }, tDe).config).toEqual({ prefix: " x ", n: 5 });
  });

  it("ein ungültiges Muster im Schema stoppt das Formular nicht (der Server entscheidet)", () => {
    const f = fieldsFromSchema({ properties: { x: { type: "string", pattern: "(" } } });
    expect(parseFormValues(f, { x: "a" }, tDe)).toEqual({ config: { x: "a" }, errors: {} });
  });
});

describe("unknownKeys", () => {
  it("nennt Werte, die das Schema nicht kennt (sie bleiben beim Speichern erhalten)", () => {
    expect(unknownKeys(fieldsFromSchema(schema), { timeoutMs: 1, alt: "x", mehr: 2 })).toEqual(["alt", "mehr"]);
  });
});
