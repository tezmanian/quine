/**
 * Konfigurationsformular aus dem `configSchema` (JSON Schema) eines Plugins. Unterstützt werden die Formen, die Plugins
 * heute brauchen: Text, Zahl, ganze Zahl, Ja/Nein, Auswahl (`enum`) und Listen einfacher Werte; alles andere wird als
 * JSON-Feld angeboten. Geprüft wird am Ende immer vom Server (`PUT /api/plugins/<name>/config`).
 */

import type { TFunction } from "@/i18n/translate";

export type FieldKind = "string" | "integer" | "number" | "boolean" | "enum" | "list" | "json";

export interface FormField {
  key: string;
  kind: FieldKind;
  title: string;
  description?: string;
  required: boolean;
  default?: unknown;
  options?: string[];
  min?: number;
  max?: number;
  pattern?: string;
  /** Bei Listen: Typ der Einträge */
  itemKind?: "string" | "integer" | "number";
}

type Schema = Record<string, unknown>;
const isObject = (v: unknown): v is Schema => typeof v === "object" && v !== null && !Array.isArray(v);

function kindOf(def: Schema): { kind: FieldKind; itemKind?: "string" | "integer" | "number" } {
  if (Array.isArray(def["enum"]) && def["enum"].every((v) => typeof v === "string")) return { kind: "enum" };
  const type = def["type"];
  if (type === "string" || type === "integer" || type === "number" || type === "boolean") return { kind: type };
  if (type === "array" && isObject(def["items"])) {
    const itemType = def["items"]["type"];
    if (itemType === "string" || itemType === "integer" || itemType === "number") return { kind: "list", itemKind: itemType };
  }
  return { kind: "json" };
}

/** Die Felder des Formulars, in der Reihenfolge des Schemas. Ein Schema ohne `properties` ergibt keine Felder. */
export function fieldsFromSchema(schema: Schema | undefined): FormField[] {
  if (!schema || !isObject(schema["properties"])) return [];
  const required = new Set(Array.isArray(schema["required"]) ? (schema["required"] as unknown[]).filter((r): r is string => typeof r === "string") : []);
  return Object.entries(schema["properties"]).flatMap(([key, raw]) => {
    if (!isObject(raw)) return [];
    const { kind, itemKind } = kindOf(raw);
    const field: FormField = {
      key,
      kind,
      title: typeof raw["title"] === "string" ? raw["title"] : key,
      required: required.has(key),
    };
    if (typeof raw["description"] === "string") field.description = raw["description"];
    if ("default" in raw) field.default = raw["default"];
    if (kind === "enum") field.options = raw["enum"] as string[];
    if (typeof raw["minimum"] === "number") field.min = raw["minimum"];
    if (typeof raw["maximum"] === "number") field.max = raw["maximum"];
    if (typeof raw["pattern"] === "string") field.pattern = raw["pattern"];
    if (itemKind) field.itemKind = itemKind;
    return [field];
  });
}

/** Wert eines Feldes als Text für das Formular (Listen: ein Eintrag je Zeile, JSON: formatiert). */
export function toInputValue(field: FormField, value: unknown): string {
  if (value === undefined || value === null) return "";
  if (field.kind === "list") return Array.isArray(value) ? value.map(String).join("\n") : "";
  if (field.kind === "json") return JSON.stringify(value, null, 2);
  if (field.kind === "boolean") return value === true ? "true" : "false";
  return String(value);
}

export type FormValues = Record<string, string | undefined>;

export interface ParsedConfig {
  config: Record<string, unknown>;
  /** Fehler je Feld (Schlüssel → Meldung); leer, wenn alles passt */
  errors: Record<string, string>;
}

/**
 * Macht aus den Texten des Formulars die Konfiguration. Leere optionale Felder entfallen (dann gilt der Standard des
 * Schemas), leere Pflichtfelder sind ein Fehler. Zahlen werden geprüft (ganz, Grenzen), JSON wird geparst.
 */
export function parseFormValues(fields: readonly FormField[], values: FormValues, t: TFunction): ParsedConfig {
  const config: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  for (const field of fields) {
    const raw = (values[field.key] ?? "").toString();
    const text = field.kind === "string" ? raw : raw.trim();
    if (field.kind === "boolean") {
      if (values[field.key] === undefined && !field.required && field.default === undefined) continue;
      config[field.key] = text === "true" || text === "on";
      continue;
    }
    if (text === "") {
      if (field.required) errors[field.key] = t("plugins.error.required");
      continue;
    }
    switch (field.kind) {
      case "string": {
        if (field.pattern !== undefined) {
          try {
            if (!new RegExp(field.pattern).test(text)) errors[field.key] = t("plugins.error.pattern", { pattern: field.pattern });
          } catch {
            // ungültiges Muster im Schema: der Server entscheidet
          }
        }
        config[field.key] = text;
        break;
      }
      case "enum": {
        if (!field.options?.includes(text)) errors[field.key] = t("plugins.error.enum");
        else config[field.key] = text;
        break;
      }
      case "integer":
      case "number": {
        const num = Number(text);
        if (!Number.isFinite(num)) errors[field.key] = t("plugins.error.number");
        else if (field.kind === "integer" && !Number.isInteger(num)) errors[field.key] = t("plugins.error.integer");
        else if (field.min !== undefined && num < field.min) errors[field.key] = t("plugins.error.min", { min: field.min });
        else if (field.max !== undefined && num > field.max) errors[field.key] = t("plugins.error.max", { max: field.max });
        else config[field.key] = num;
        break;
      }
      case "list": {
        const items = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
        if (field.itemKind === "string") config[field.key] = items;
        else {
          const nums = items.map(Number);
          if (nums.some((n) => !Number.isFinite(n) || (field.itemKind === "integer" && !Number.isInteger(n)))) errors[field.key] = t("plugins.error.list");
          else config[field.key] = nums;
        }
        break;
      }
      case "json": {
        try {
          config[field.key] = JSON.parse(text) as unknown;
        } catch {
          errors[field.key] = t("plugins.error.json");
        }
        break;
      }
    }
  }
  return { config, errors };
}

/** Schlüssel der Konfiguration, die das Schema nicht kennt: Sie bleiben beim Speichern erhalten statt still zu verschwinden. */
export function unknownKeys(fields: readonly FormField[], config: Record<string, unknown>): string[] {
  const known = new Set(fields.map((f) => f.key));
  return Object.keys(config).filter((k) => !known.has(k));
}
