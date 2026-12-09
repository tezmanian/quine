import type { Format } from "./format";
import type { TFunction } from "./translate";

/** Übersetzung und Formatierung in einem Argument (für reine Funktionen in `lib/`). */
export interface I18nCtx {
  t: TFunction;
  format: Format;
}
