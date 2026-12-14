/** Fehler des Gitea-Plugins. Die Meldung ist für Menschen gedacht und enthält nie das Token. */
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
  owner: string;
  repo: string;
}

const NAME = /^[A-Za-z0-9_](?:[A-Za-z0-9._-]*[A-Za-z0-9_])?$/;

/**
 * Nur `<baseUrl>/<owner>/<repo>` (mit oder ohne `.git`, mit oder ohne abschließenden Schrägstrich); Schema, Host und Port müssen
 * zu `baseUrl` passen. Alles andere (anderer Host, Zugangsdaten, Anfrage, weitere Pfadteile, ssh, file) wirft.
 */
export function parseRepoUrl(repoUrl: string, base: URL): RepoRef {
  const expected = `${base.origin}${base.pathname.replace(/\/+$/, "")}/<owner>/<repo>`;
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
  if (parts.length !== 2) throw new ScmError(`repoUrl muss ${expected} sein`);
  const owner = parts[0] as string;
  const repo = (parts[1] as string).replace(/\.git$/, "");
  if (!NAME.test(owner) || !NAME.test(repo) || repo === "." || repo === "..") throw new ScmError("repoUrl enthält einen ungültigen Owner oder Repo-Namen");
  return { owner, repo };
}
