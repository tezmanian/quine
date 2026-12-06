/** Fehler des GitHub-Plugins. Die Meldung ist für Menschen gedacht und enthält nie das Token. */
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
 * Nur `https://github.com/<owner>/<repo>` (mit oder ohne `.git`, mit oder ohne abschließenden Schrägstrich).
 * Alles andere (anderer Host, Zugangsdaten in der URL, Port, Anfrage, weitere Pfadteile, ssh, file) wirft.
 */
export function parseRepoUrl(repoUrl: string): RepoRef {
  let url: URL;
  try {
    url = new URL(repoUrl);
  } catch {
    throw new ScmError("repoUrl ist keine gültige URL (erwartet: https://github.com/<owner>/<repo>)");
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port !== "") {
    throw new ScmError("repoUrl muss https://github.com/<owner>/<repo> sein");
  }
  if (url.username !== "" || url.password !== "") throw new ScmError("repoUrl darf keine Zugangsdaten enthalten");
  if (url.search !== "" || url.hash !== "") throw new ScmError("repoUrl darf keine Anfrage und keinen Anker enthalten");
  const parts = url.pathname.split("/").filter((p, i, all) => !(p === "" && (i === 0 || i === all.length - 1)));
  if (parts.length !== 2) throw new ScmError("repoUrl muss https://github.com/<owner>/<repo> sein");
  const owner = parts[0] as string;
  const repo = (parts[1] as string).replace(/\.git$/, "");
  if (!NAME.test(owner) || !NAME.test(repo) || repo === "." || repo === "..") throw new ScmError("repoUrl enthält einen ungültigen Owner oder Repo-Namen");
  return { owner, repo };
}
