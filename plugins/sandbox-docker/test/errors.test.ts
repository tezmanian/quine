import { describe, expect, it } from "vitest";
import { excerpt } from "../src/errors.js";

const DOCKER = [
  '#0 building with "default" instance using docker driver',
  "",
  "#1 [internal] load build definition from Dockerfile",
  "#1 DONE 0.0s",
  '#5 ERROR: failed to compute cache key: "/selftest.sh": not found',
  "",
  "------",
  " > [4/9] COPY selftest.sh /opt/quine/selftest.sh:",
  "------",
].join("\n");

describe("excerpt", () => {
  it("Standard: die ersten Zeilen", () => {
    expect(excerpt("a\nb\nc\nd")).toBe("a | b | c");
    expect(excerpt("a\nb\nc\nd", 2)).toBe("a | b");
  });

  it("Ende-Modus zeigt die Fehlerzeile am Ende der Docker-Ausgabe", () => {
    const out = excerpt(DOCKER, 3, 500, { from: "end" });
    expect(out).toContain('"/selftest.sh": not found');
    expect(out).not.toContain("building with");
  });

  it("ohne Treffer die letzten Zeilen ohne Leerzeilen", () => {
    expect(excerpt("a\n\nb\nc\nd\n", 2, 500, { from: "end" })).toBe("c | d");
  });

  it("nimmt bei vielen Treffern die letzten, in Originalreihenfolge", () => {
    expect(excerpt("error: 1\nerror: 2\nerror: 3\nerror: 4", 2, 500, { from: "end" })).toBe("error: 3 | error: 4");
  });

  it("maskiert Zugangsdaten in URLs", () => {
    const out = excerpt("x\nERROR: failed to fetch https://ghp_secret@github.com/a/b.git", 3, 500, { from: "end" });
    expect(out).toContain("https://***@github.com");
    expect(out).not.toContain("ghp_secret");
    expect(excerpt("fatal https://user:pw@host/x")).not.toContain("pw");
  });

  it("kürzt auf maxLength", () => {
    const out = excerpt(`ERROR: ${"x".repeat(1000)}`, 3, 50, { from: "end" });
    expect(out).toHaveLength(50);
    expect(out.endsWith("...")).toBe(true);
  });
});
