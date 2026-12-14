/** Hosts, für die http statt https erlaubt ist (Tests, lokale Entwicklung); exakt verglichen, wie `URL.hostname` sie liefert. */
export const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

export const DEFAULT_USERNAME_CLAIM = "preferred_username";
export const DEFAULT_GROUPS_CLAIM = "groups";

export interface OidcConfig {
  /** Leer = nicht eingerichtet */
  issuer: string;
  usernameClaim: string;
  groupsClaim: string;
  /** Leer = kein zusätzlicher Scope */
  groupsScope: string;
  caFile: string | undefined;
}

/** `null` = gültig. Der Wert wird nur geprüft, nie normalisiert (der Issuer wird exakt verglichen). */
export function validateIssuer(value: string): string | null {
  if (value === "") return "leer";
  if (/\s/.test(value)) return "enthält Leerzeichen";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "keine gültige absolute URL";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "nur https erlaubt";
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.includes(url.hostname)) return "http ist nur für localhost, 127.0.0.1 und [::1] erlaubt";
  if (url.username !== "" || url.password !== "" || value.includes("@")) return "enthält Zugangsdaten";
  if (url.search !== "" || value.includes("?")) return "enthält einen Query-Teil";
  if (url.hash !== "" || value.includes("#")) return "enthält ein Fragment";
  return null;
}

/** Ob die URL erlaubt ist: https immer, http nur für Loopback. */
export function isAllowedScheme(url: URL): boolean {
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname));
}

function str(v: unknown, fallback: string): string {
  return typeof v === "string" ? v : fallback;
}

/** Liest die (bereits vom Plugin-Host gegen das Schema geprüfte) Konfiguration; Fehlendes bekommt die Standardwerte. */
export function parseConfig(raw: Record<string, unknown> | undefined): OidcConfig {
  const c = raw ?? {};
  const caFile = c["caFile"];
  return {
    issuer: str(c["issuer"], ""),
    usernameClaim: str(c["usernameClaim"], DEFAULT_USERNAME_CLAIM) || DEFAULT_USERNAME_CLAIM,
    groupsClaim: str(c["groupsClaim"], DEFAULT_GROUPS_CLAIM) || DEFAULT_GROUPS_CLAIM,
    groupsScope: str(c["groupsScope"], ""),
    caFile: typeof caFile === "string" && caFile !== "" ? caFile : undefined,
  };
}
