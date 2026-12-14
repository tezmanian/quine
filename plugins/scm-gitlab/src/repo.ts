/** Fehler des GitLab-Plugins. Die Meldung ist für Menschen gedacht und enthält nie das Token. */
export class ScmError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ScmError";
  }
}

export interface RepoRef {
  /** Namespace (Gruppe, ggf. verschachtelt `a/b/c`, oder Benutzer) */
  namespace: string;
  /** Projektname (Pfad-Segment, ohne `.git`) */
  project: string;
  /** Voller Pfad `namespace/project` */
  path: string;
}

const NAME = /^[A-Za-z0-9_](?:[A-Za-z0-9._-]*[A-Za-z0-9_])?$/;
/** Gruppen können tief verschachtelt sein (GitLab erlaubt 20 Ebenen); mehr als das gibt es nicht. */
const MAX_SEGMENTS = 21;

/**
 * Nur `<baseUrl>/<namespace>/<projekt>` (Namespace mit verschachtelten Gruppen `a/b`, mit oder ohne `.git`, mit oder ohne abschließenden
 * Schrägstrich); Schema, Host und Port müssen zu `baseUrl` passen. Alles andere (anderer Host, Zugangsdaten, Anfrage, GitLab-Unterseiten
 * wie `/-/merge_requests`, ssh, file) wirft.
 */
export function parseRepoUrl(repoUrl: string, base: URL): RepoRef {
  const expected = `${base.origin}${base.pathname.replace(/\/+$/, "")}/<namespace>/<projekt>`;
  let url: URL;
  try {
    url = new URL(repoUrl);
  } catch {
    throw new ScmError(`repoUrl ist keine gültige URL (erwartet: ${expected})`);
  }
  if (url.origin !== base.origin) throw new ScmError(`repoUrl muss zu baseUrl passen (${expected})`);
  if (url.username !== "" || url.password !== "") throw new ScmError("repoUrl darf keine Zugangsdaten enthalten");
  if (url.search !== "" || url.hash !== "") throw new ScmError("repoUrl darf keine Anfrage und keinen Anker enthalten");
  const prefix = base.pathname.replace(/\/+$/, "");
  if (prefix !== "" && !url.pathname.startsWith(`${prefix}/`)) throw new ScmError(`repoUrl muss zu baseUrl passen (${expected})`);
  const rest = url.pathname.slice(prefix.length);
  const parts = rest.split("/").filter((p, i, all) => !(p === "" && (i === 0 || i === all.length - 1)));
  if (parts.length < 2 || parts.length > MAX_SEGMENTS) throw new ScmError(`repoUrl muss ${expected} sein`);
  const last = (parts[parts.length - 1] as string).replace(/\.git$/, "");
  const segments = [...parts.slice(0, -1), last];
  for (const segment of segments) {
    if (!NAME.test(segment) || /\.(?:git|atom)$/.test(segment)) throw new ScmError("repoUrl enthält einen ungültigen Namespace oder Projektnamen");
  }
  return { namespace: segments.slice(0, -1).join("/"), project: last, path: segments.join("/") };
}
