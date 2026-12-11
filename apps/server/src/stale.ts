/**
 * Veraltete Pull Requests (`merge.updateBranch`): reine Regeln, ohne Hoster und ohne Zustand.
 *
 * Ein PR ist veraltet, wenn der Standard-Branch weiter ist als die Merge-Basis und die Code-Dateien, die der PR seit der Merge-Basis
 * geändert hat, sich mit denen überschneiden, die der Standard-Branch seit dieser Basis geändert hat. Markdown (`*.md`) zählt nicht.
 */

export const UPDATE_BRANCH_MODES = ["overlap", "always", "off"] as const;
export type UpdateBranchMode = (typeof UPDATE_BRANCH_MODES)[number];

const isCode = (path: string): boolean => !/\.md$/i.test(path);

/** Überschneiden sich die Code-Dateien (ohne `*.md`) beider Seiten? Umbenennungen liefern alten und neuen Pfad. */
export function isStale(prFiles: readonly string[], mainFiles: readonly string[]): boolean {
  const pr = new Set(prFiles.filter(isCode));
  return mainFiles.some((f) => isCode(f) && pr.has(f));
}

/** Muss main nachgezogen werden? `off` nie, `always` sobald main weiter ist, `overlap` nur bei Überschneidung. */
export function shouldUpdate(mode: UpdateBranchMode, behindBy: number, prFiles: readonly string[], mainFiles: readonly string[]): boolean {
  if (mode === "off" || behindBy <= 0) return false;
  return mode === "always" ? true : isStale(prFiles, mainFiles);
}
