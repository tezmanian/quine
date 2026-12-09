import { describe, expect, it } from "vitest";
import { tDe, tEn } from "./helpers/i18n";
import { errorText } from "@/i18n/translate";

class FakeError extends Error {
  constructor(readonly code: string, message: string, readonly details?: unknown) {
    super(message);
  }
}

describe("errorText", () => {
  it("bekannter Code: Text der gewählten Sprache", () => {
    const e = new FakeError("login_taken", "Dieser Login ist schon vergeben.");
    expect(errorText(e, tDe)).toBe("Dieser Login ist schon vergeben.");
    expect(errorText(e, tEn)).toBe("This login is already taken.");
  });
  it("unreachable: Platzhalter für die Adresse aus details, ohne Servertext", () => {
    const e = new FakeError("unreachable", "Der Server ist nicht erreichbar (http://s:3001): connect ECONNREFUSED", { address: "http://s:3001" });
    expect(errorText(e, tDe)).toBe("Der Server ist nicht erreichbar (http://s:3001)");
    expect(errorText(e, tEn)).toBe("The server is unreachable (http://s:3001)");
  });
  it("unbekannter Code: Meldung des Servers", () => {
    expect(errorText(new FakeError("etwas_neues", "Servertext"), tEn)).toBe("Servertext");
  });
  it("Code ohne Meldung des Servers, Details als Liste und Nicht-Fehler", () => {
    expect(errorText(new FakeError("invalid_decisions", "Ungültige Entscheidungen: x", ["x"]), tEn)).toBe("Ungültige Entscheidungen: x");
    expect(errorText("kaputt", tEn)).toBe("kaputt");
    expect(errorText(undefined, tEn)).toBe("undefined");
  });
  it("jeder Fehlercode mit festem Text hat in beiden Sprachen einen Eintrag", () => {
    for (const code of ["upload_failed", "invalid_gzip", "auth_disabled", "local_disabled", "invalid_upload", "no_local_account", "wrong_password", "last_admin", "origin_not_allowed", "internal", "busy", "login_taken", "no_changes", "empty_upload", "export_running", "import_running", "import_expired", "password_change_required"]) {
      const e = new FakeError(code, "SERVER");
      expect(errorText(e, tDe), code).not.toBe("SERVER");
      expect(errorText(e, tEn), code).not.toBe("SERVER");
    }
  });
});
