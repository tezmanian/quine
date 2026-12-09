import { createFormat } from "@/i18n/format";
import { createT } from "@/i18n/translate";
import { getCatalog, referenceCatalog } from "@/i18n/messages";

/** Übersetzer und Formatierer für Tests (Zeitzone fest: UTC). */
export const tDe = createT("de", getCatalog("de"), referenceCatalog);
export const tEn = createT("en", getCatalog("en"), referenceCatalog);
export const ctxDe = { t: tDe, format: createFormat("de", "UTC") };
export const ctxEn = { t: tEn, format: createFormat("en", "UTC") };
