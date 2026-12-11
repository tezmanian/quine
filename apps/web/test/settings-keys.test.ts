import { describe, expect, it } from "vitest";
import { formatMissing, missingSettingKeys } from "./helpers/settings-keys";

describe("missingSettingKeys", () => {
  const defs = [
    { key: "a.eins", label: "Eins", description: "Beschreibung eins" },
    { key: "b.zwei", label: "Zwei", description: "Beschreibung zwei", optionLabels: { on: "An" } },
  ];
  const sections = [{ id: "neu", title: "Neu", description: "Neuer Abschnitt" }];

  it("nennt alle fehlenden Schlüssel beider Sprachen auf einmal", () => {
    const de = { "settings.a_eins.label": "Eins", "settings.b_zwei.label": "Falsch" };
    const en = { "settings.a_eins.label": "One" };
    const problems = missingSettingKeys(defs, sections, { de, en });
    const text = formatMissing(problems);
    for (const part of [
      "messages/de/settings.json: settings.a_eins.description fehlt",
      "messages/en/settings.json: settings.a_eins.description fehlt",
      "messages/de/settings.json: settings.b_zwei.label weicht vom Servertext ab",
      "messages/en/settings.json: settings.b_zwei.label fehlt",
      "messages/de/settings.json: settings.b_zwei.description fehlt",
      "messages/de/settings.json: settings.b_zwei.options.on fehlt",
      "messages/en/settings.json: settings.group.neu.title fehlt",
      "messages/de/settings.json: settings.group.neu.description fehlt",
    ]) expect(text).toContain(part);
    expect(problems.length).toBeGreaterThanOrEqual(10);
  });

  it("vollständig: keine Meldung", () => {
    const de = { "settings.a_eins.label": "Eins", "settings.a_eins.description": "Beschreibung eins" };
    expect(missingSettingKeys([defs[0]!], [], { de, en: de })).toEqual([]);
  });
});
