import { statSync } from "node:fs";
import { isAbsolute, posix, resolve, sep } from "node:path";
import { SandboxError } from "./errors.js";

export interface MountInput {
  host: string;
  container: string;
  readOnly: boolean;
}

/** Wo der Klon im Container liegt. */
export const WORKSPACE_PATH = "/workspace";

const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const HOST = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})+$`);
const WILDCARD = new RegExp(`^\\*\\.${HOST_LABEL}(?:\\.${HOST_LABEL})+$`);
const IMAGE = /^[a-z0-9][a-zA-Z0-9._/:@-]{0,254}$/;

/**
 * Prüft die erlaubten Hosts: Hostnamen oder `*.domain.tld` (nur Subdomains). Keine IP-Adressen,
 * kein `*` allein, kein `*.tld`, keine Schemas oder Ports. Gleiche Regeln wie im Egress-Proxy
 * (`image/egress-proxy.mjs`) und im Manifest-Schema des Plugin-Hosts.
 */
export function normalizeAllowList(hosts: readonly string[]): string[] {
  const result: string[] = [];
  for (const entry of hosts) {
    const e = typeof entry === "string" ? entry.trim().toLowerCase().replace(/\.$/, "") : "";
    // Die letzte Bezeichnung muss einen Buchstaben enthalten: "127.1" oder "0x7f.1" könnten sonst als IP-Adresse gelesen werden.
    const hasLetterTld = /[a-z]/.test(e.slice(e.lastIndexOf(".") + 1));
    if (!((WILDCARD.test(e) || HOST.test(e)) && hasLetterTld)) {
      throw new SandboxError("invalid_input", `networkAllow: ungültiger Eintrag ${JSON.stringify(String(entry)).slice(0, 80)}`);
    }
    if (!result.includes(e)) result.push(e);
  }
  return result;
}

export function validateImage(image: string): string {
  if (typeof image !== "string" || !IMAGE.test(image)) {
    throw new SandboxError("invalid_input", `Ungültiger Image-Name: ${JSON.stringify(String(image)).slice(0, 80)}`);
  }
  return image;
}

const FORBIDDEN_CHARS = /[,"\u0000-\u001f]/;

function isDockerSocket(path: string): boolean {
  return /docker[._]sock|docker_engine|dockerDesktopLinuxEngine|\\\\\.\\pipe\\/i.test(path);
}

function within(root: string, path: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  const r = norm(root);
  const p = norm(path);
  return p === r || p.startsWith(r.endsWith(sep) ? r : r + sep);
}

/**
 * Prüft die Mounts. Jeder Mount ist schreibgeschützt, außer sein Quellordner liegt unter einem der
 * `writableRoots`. Verboten: Quellen, die es nicht gibt (Docker würde sie sonst als root anlegen),
 * der Docker-Socket, Ziele außerhalb von `/` oder unter `/workspace`, Doppelte und Zeichen, mit denen
 * sich Optionen von `--mount` einschleusen ließen.
 */
export function validateMounts(mounts: readonly MountInput[] | undefined, writableRoots: readonly string[]): MountInput[] {
  const seen = new Set<string>();
  return (mounts ?? []).map((m) => {
    const { host, container } = m;
    if (typeof host !== "string" || typeof container !== "string" || typeof m.readOnly !== "boolean") {
      throw new SandboxError("invalid_input", "Mount braucht host, container und readOnly");
    }
    if (!isAbsolute(host) || FORBIDDEN_CHARS.test(host)) {
      throw new SandboxError("invalid_input", `Mount: host muss ein absoluter Pfad ohne Komma, Anführungszeichen und Steuerzeichen sein: ${host.slice(0, 80)}`);
    }
    if (isDockerSocket(host)) throw new SandboxError("invalid_input", "Mount: der Docker-Socket darf nicht in die Sandbox");
    try {
      statSync(host);
    } catch {
      throw new SandboxError("invalid_input", `Mount: Quelle existiert nicht: ${host.slice(0, 120)}`);
    }
    // Nur absolute, schon normalisierte Pfade ohne Schrägstrich am Ende (kein "..", "." oder "//").
    if (
      !container.startsWith("/") ||
      FORBIDDEN_CHARS.test(container) ||
      posix.normalize(container) !== container ||
      (container.length > 1 && container.endsWith("/"))
    ) {
      throw new SandboxError("invalid_input", `Mount: container muss ein absoluter, normalisierter Pfad sein: ${container.slice(0, 80)}`);
    }
    const t = container;
    if (t === "/" || t === WORKSPACE_PATH || t.startsWith(`${WORKSPACE_PATH}/`)) {
      throw new SandboxError("invalid_input", `Mount: Ziel ${t} ist nicht erlaubt`);
    }
    if (seen.has(t)) throw new SandboxError("invalid_input", `Mount: Ziel ${t} doppelt`);
    seen.add(t);
    if (!m.readOnly && !writableRoots.some((root) => within(root, host))) {
      throw new SandboxError(
        "invalid_input",
        `Mount ${host.slice(0, 120)} ist beschreibbar, liegt aber nicht unter writableMountRoots (Anmeldeordner nur lesend einhängen)`,
      );
    }
    return { host, container: t, readOnly: m.readOnly };
  });
}
