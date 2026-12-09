/** Abstand zum Ende (in Pixeln), bis zu dem die Box noch als „unten“ gilt (Subpixel-Rundung, Zoom). */
export const BOTTOM_THRESHOLD = 8;

export interface ScrollMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

/** Steht der Container am Ende (oder ist er nicht scrollbar)? */
export function isAtBottom(m: ScrollMetrics, threshold: number = BOTTOM_THRESHOLD): boolean {
  return m.scrollHeight - m.scrollTop - m.clientHeight <= threshold;
}

/** „Zum Ende“ nur zeigen, wenn Zeilen da sind und man nicht unten ist. */
export function showJumpToEnd(atBottom: boolean, hasLines: boolean): boolean {
  return hasLines && !atBottom;
}
