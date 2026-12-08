# Offene Punkte: Review-Agent (Entscheidung 0022, Baustein C)

Dieser Baustein ist **nicht gebaut**. Die Voraussetzung fehlt im Branch.

1. **#66 (Auswahl-Typ im Register) fehlt.** `apps/server/src/settings.ts` kennt nur `int` und `bool` (`SettingDef = IntSettingDef | BoolSettingDef`). Es gibt keinen Auswahl-Typ und keine Optionen. Der Eintrag `review.agent` (`off`/`advise`/`gate`) braucht aber genau diesen Typ. Der Plan schließt einen eigenen Typ in diesem PR ausdrücklich aus, also baue ich Baustein C erst nach #66.
2. Teil A (`ci-repair.ts`, `checks-failed`) und Teil B (`review-feedback.ts`, `requestChanges(…, "review")`) sind im Branch. Teil B kennt die Quelle aber nur als `"review"`, nicht als Wahrheitswert. Die Erweiterung auf `"review" | "review-agent"` ist Teil von C und steht noch aus.
3. Wenn der Auswahl-Typ aus #66 `off`/`advise`/`gate` nicht ausdrücken kann (z. B. nur `off`/`warn`/`block` fest verdrahtet), bitte hier klären, bevor C beginnt.

Nächster Schritt: #66 mergen und den Branch darauf aufsetzen, dann Baustein C nach dem freigegebenen Plan bauen. Im PR-Text steht #66 als Voraussetzung.
