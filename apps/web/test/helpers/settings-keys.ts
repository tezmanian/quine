import { groupMessageKey, settingMessageKey } from "@/lib/settings-form";

export interface RegistryDef {
  key: string;
  label: string;
  description: string;
  optionLabels?: Record<string, string> | undefined;
}
export interface RegistrySection {
  id: string;
  title: string;
  description: string;
}
export type Catalog = Record<string, string | undefined>;

/**
 * Sammelt alle fehlenden oder abweichenden Übersetzungsschlüssel der Einstellungen (Label, Beschreibung, Optionen, Abschnitte)
 * in beiden Sprachen, statt beim ersten abzubrechen. Deutsch muss dem Servertext gleichen, Englisch nur vorhanden sein.
 */
export function missingSettingKeys(defs: RegistryDef[], sections: RegistrySection[], catalogs: { de: Catalog; en: Catalog }): string[] {
  const problems: string[] = [];
  const check = (key: string, serverText: string): void => {
    const de = catalogs.de[key];
    if (de === undefined || de === "") problems.push(`messages/de/settings.json: ${key} fehlt`);
    else if (de !== serverText) problems.push(`messages/de/settings.json: ${key} weicht vom Servertext ab (erwartet „${serverText}“, ist „${de}“)`);
    if (!catalogs.en[key]) problems.push(`messages/en/settings.json: ${key} fehlt`);
  };
  for (const d of defs) {
    for (const part of ["label", "description"] as const) check(settingMessageKey(d.key, part), d[part]);
    for (const [value, text] of Object.entries(d.optionLabels ?? {})) check(settingMessageKey(d.key, `options.${value}`), text);
  }
  for (const s of sections) for (const part of ["title", "description"] as const) check(groupMessageKey(s.id, part), s[part]);
  return problems;
}

export const formatMissing = (problems: string[]): string => `Fehlende Schlüssel (in apps/web/src/messages/<sprache>/settings.json ergänzen):\n${problems.map((p) => `- ${p}`).join("\n")}`;
