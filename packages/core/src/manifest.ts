import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { ExtensionPoint, PluginManifest } from "@quine/plugin-sdk";
import { ManifestError } from "./errors.js";

export const MANIFEST_FILE = "quine-plugin.json";

export const EXTENSION_POINTS = [
  "agent",
  "scm",
  "tracker",
  "storage",
  "sandbox",
  "analyzer",
  "notifier",
  "trigger",
  "workflow-step",
  "auth",
] as const satisfies readonly ExtensionPoint[];

// Prüft zur Compile-Zeit, dass die Liste alle Erweiterungspunkte des SDK enthält.
type MissingExtensionPoint = Exclude<ExtensionPoint, (typeof EXTENSION_POINTS)[number]>;
const allExtensionPointsListed: MissingExtensionPoint extends never ? true : false = true;
void allExtensionPointsListed;

/** semver 2.0.0 (offizieller Ausdruck von semver.org) */
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const nonEmpty = z.string().min(1);

/**
 * Netzwerk-Eintrag: exakter Host oder Wildcard `*.domain` (Entscheidung 0001, Punkt 10).
 * Ein alleinstehendes `*` und `*` an anderer Stelle sind verboten; die Domain
 * hinter `*.` muss selbst mindestens einen Punkt haben (kein `*.com`).
 */
const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const HOST = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})*$`, "i");
const WILDCARD_HOST = new RegExp(`^\\*\\.${HOST_LABEL}(?:\\.${HOST_LABEL})+$`, "i");
export function isWildcardHost(entry: string): boolean {
  return entry.startsWith("*.");
}
const networkEntry = z
  .string()
  .refine((s) => (s.includes("*") ? WILDCARD_HOST.test(s) : HOST.test(s)), {
    message: "muss ein Hostname oder eine Wildcard der Form *.domain.tld sein",
  });

/**
 * zod-Schema für `PluginManifest`. Unbekannte Felder werden abgelehnt (strict),
 * damit Tippfehler bei Rechten nicht still ignoriert werden.
 */
export const pluginManifestSchema = z
  .object({
    name: nonEmpty,
    version: z.string().regex(SEMVER, "muss semver sein, z. B. 0.1.0"),
    extensionPoint: z.enum(EXTENSION_POINTS),
    displayName: nonEmpty,
    description: z.string().optional(),
    permissions: z
      .object({
        network: z.array(networkEntry).optional(),
        filesystem: z.enum(["none", "workspace", "data-dir"]).optional(),
        spawn: z.array(nonEmpty).optional(),
        secrets: z.array(nonEmpty).optional(),
      })
      .strict(),
    configSchema: z.record(z.unknown()).optional(),
    /**
     * Fähigkeiten eines Agent-Plugins (Entscheidung 0036, Abschnitt 8): Muster der Modellnamen, Aufwandsstufen, Skills, Subagents.
     * Nur Auskunft für Server und Web-UI; der SDK-Typ `PluginManifest` bleibt unverändert.
     */
    capabilities: z
      .object({
        models: z.array(z.string().max(300)).max(20).optional(),
        efforts: z.array(z.string().max(20)).max(10).optional(),
        skills: z.boolean().optional(),
        subagents: z.boolean().optional(),
        /** MCP-Server per HTTP (Entscheidung 0037) */
        mcpHttp: z.boolean().optional(),
        /** Der Agent kann Bilder lesen (Vorschau je PR: Screenshots im Review) */
        images: z.boolean().optional(),
        /** Sandbox: Mounts nach `/workspace/<id>` für weitere Repos (Entscheidung 0039) */
        multiRepoMounts: z.boolean().optional(),
      })
      .strict()
      .optional(),
    mcp: z
      .object({
        command: nonEmpty,
        args: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

// Prüft zur Compile-Zeit, dass das Schema genau den SDK-Typ ergibt.
type Parsed = z.infer<typeof pluginManifestSchema>;
const parsedIsManifest: Parsed extends PluginManifest ? (PluginManifest extends Parsed ? true : false) : false = true;
void parsedIsManifest;

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(Wurzel)";
    return `${path}: ${issue.message}`;
  });
}

/** Prüft einen bereits geparsten Wert gegen `PluginManifest`. */
export function parseManifest(value: unknown, source = MANIFEST_FILE): PluginManifest {
  const result = pluginManifestSchema.safeParse(value);
  if (!result.success) {
    throw new ManifestError(`${source} ist ungültig`, formatIssues(result.error));
  }
  return result.data;
}

/** Liest und prüft eine quine-plugin.json. */
export async function readManifest(path: string): Promise<PluginManifest> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (cause) {
    throw new ManifestError(`${path} kann nicht gelesen werden`, [], { cause });
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (cause) {
    throw new ManifestError(`${path} ist kein gültiges JSON`, [], { cause });
  }
  return parseManifest(json, path);
}
