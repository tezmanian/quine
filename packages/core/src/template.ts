import { Liquid } from "liquidjs";

/**
 * Gemeinsame Template-Engine (LiquidJS) für Server, Worker und Web: strikt (unbekannte Variable oder Filter ⇒ Fehler),
 * ohne Dateisystem (`include`/`render`/`layout` scheitern) und mit Grenzen für Länge, Laufzeit und Speicher.
 * Erster Einsatz: Branch-Namen (`branch-name.ts`); gedacht auch für PR-Titel und Commit-Texte.
 */

/** Längste erlaubte Vorlage (Zeichen) */
export const MAX_TEMPLATE_LENGTH = 500;
/** Längstes Ergebnis (Zeichen); längere Ergebnisse sind ein Fehler */
export const MAX_RENDER_LENGTH = 2000;

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

/** Umlaute und Akzente transliterieren, Kleinbuchstaben, nur `a-z0-9-`, mehrfache `-` zusammenfassen, Ränder bereinigen. */
export function slugify(input: unknown): string {
  return String(input ?? "")
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/Ä/g, "Ae")
    .replace(/Ö/g, "Oe")
    .replace(/Ü/g, "Ue")
    .replace(/ß/g, "ss")
    .replace(/ẞ/g, "SS")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function count(n: unknown, name: string): number {
  const value = Number(n);
  if (!Number.isFinite(value) || value < 0) throw new TemplateError(`Filter ${name}: Die Zahl muss 0 oder größer sein`);
  return Math.floor(value);
}

function createEngine(): Liquid {
  const engine = new Liquid({
    strictVariables: true,
    strictFilters: true,
    relativeReference: false,
    parseLimit: 10_000,
    renderLimit: 200,
    memoryLimit: 1_000_000,
    // Kein Dateisystem: jeder Zugriff (include/render/layout) wirft.
    fs: {
      readFileSync() {
        throw new Error("Dateizugriff ist in Vorlagen nicht erlaubt");
      },
      async readFile() {
        throw new Error("Dateizugriff ist in Vorlagen nicht erlaubt");
      },
      existsSync: () => false,
      async exists() {
        return false;
      },
      resolve: (_root: string, file: string) => file,
    },
  });
  engine.registerFilter("words", (value: unknown, n: unknown) => String(value ?? "").split(/\s+/).filter(Boolean).slice(0, count(n, "words")).join(" "));
  engine.registerFilter("chars", (value: unknown, n: unknown) => Array.from(String(value ?? "")).slice(0, count(n, "chars")).join(""));
  engine.registerFilter("slug", (value: unknown) => slugify(value));
  return engine;
}

const engine = createEngine();

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Liquid hängt Zeilen- und Quelltext-Ausschnitt an; für die Meldung reicht die erste Zeile.
  return message.split("\n")[0] ?? message;
}

function checkLength(template: string): void {
  if (template.length > MAX_TEMPLATE_LENGTH) throw new TemplateError(`Die Vorlage darf höchstens ${MAX_TEMPLATE_LENGTH} Zeichen lang sein`);
}

/** Vorlage rendern. Wirft `TemplateError` bei Syntaxfehler, unbekannter Variable oder Filter, Grenzüberschreitung. */
export function renderTemplate(template: string, vars: Record<string, unknown>): string {
  checkLength(template);
  try {
    const result = engine.parseAndRenderSync(template, vars);
    if (result.length > MAX_RENDER_LENGTH) throw new TemplateError(`Das Ergebnis der Vorlage ist länger als ${MAX_RENDER_LENGTH} Zeichen`);
    return result;
  } catch (error) {
    if (error instanceof TemplateError) throw error;
    throw new TemplateError(describe(error));
  }
}

/** Prüft eine Vorlage (Syntax, Variablen, Filter) gegen Beispielwerte. Gibt `null` oder die Fehlermeldung zurück. */
export function validateTemplate(template: string, sampleVars: Record<string, unknown>): string | null {
  try {
    renderTemplate(template, sampleVars);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
