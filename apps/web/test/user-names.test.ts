import { describe, expect, it } from "vitest";
import { displayUser } from "@/lib/user-names";

const names = [{ id: "0192f4a0-aaaa-7000-8000-000000000001", displayName: "Ada Lovelace" }];

describe("displayUser", () => {
  it("system und github:<login> bleiben, wie sie sind", () => {
    expect(displayUser("system", names)).toBe("system");
    expect(displayUser("github:octocat", names)).toBe("github:octocat");
  });
  it("Benutzer-ID wird zum Namen", () => {
    expect(displayUser("0192f4a0-aaaa-7000-8000-000000000001", names)).toBe("Ada Lovelace");
  });
  it("unbekannte ID: gekürzt; kurze ID unverändert; leer: leer", () => {
    expect(displayUser("0192f4a0-bbbb-7000-8000-000000000002", names)).toBe("0192f4a0…");
    expect(displayUser("abc", names)).toBe("abc");
    expect(displayUser(undefined, names)).toBe("");
    expect(displayUser("", names)).toBe("");
  });
});
