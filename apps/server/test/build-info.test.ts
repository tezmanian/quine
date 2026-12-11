import { describe, expect, it } from "vitest";
import { MAX_NOTES_PER_PR, MAX_NOTE_LENGTH, buildSha, parseDeployNotes, sameSha } from "../src/build-info.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const failing = () => {
  throw new Error("kein git");
};

describe("buildSha", () => {
  it("nimmt QUINE_BUILD_SHA (klein geschrieben, ohne Leerraum), ohne Git-Aufruf", () => {
    let calls = 0;
    expect(buildSha({ QUINE_BUILD_SHA: ` ${SHA.toUpperCase()}\n` }, () => (calls++, SHA))).toBe(SHA);
    expect(buildSha({ QUINE_BUILD_SHA: "abc1234" }, failing)).toBe("abc1234");
    expect(calls).toBe(0);
  });

  it.each(["abc", "g".repeat(10), "a".repeat(41), "abc 1234", "$(id)"])("verwirft ungültigen Wert %j und fällt auf git zurück", (value) => {
    expect(buildSha({ QUINE_BUILD_SHA: value }, () => `${SHA}\n`)).toBe(SHA);
    expect(buildSha({ QUINE_BUILD_SHA: value }, failing)).toBeUndefined();
  });

  it("ohne Variable: git rev-parse HEAD im Arbeitsverzeichnis", () => {
    const seen: unknown[] = [];
    expect(buildSha({}, (args, cwd) => (seen.push(args, cwd), `${SHA}\n`), "/srv/quine")).toBe(SHA);
    expect(seen).toEqual([["rev-parse", "HEAD"], "/srv/quine"]);
  });

  it("kein Git oder unsinnige Ausgabe: undefined", () => {
    expect(buildSha({}, failing)).toBeUndefined();
    expect(buildSha({}, () => "fatal: not a git repository")).toBeUndefined();
    expect(buildSha({}, () => "")).toBeUndefined();
  });
});

describe("sameSha", () => {
  it("kurze und lange ID desselben Commits sind gleich", () => {
    expect(sameSha(SHA, SHA.slice(0, 7))).toBe(true);
    expect(sameSha(SHA.slice(0, 8).toUpperCase(), SHA)).toBe(true);
    expect(sameSha(SHA, "fedcba9876")).toBe(false);
  });
});

describe("parseDeployNotes", () => {
  it("liest Aufzählungspunkte im Abschnitt „## Deploy“ bis zur nächsten Überschrift", () => {
    const body = ["## Ziel", "- kein Hinweis", "", "## Deploy", "- Neue Umgebungsvariable `QUINE_REPO_URL`", "* Worker neu starten", "+ Migration der Datei x.json", "- Sonst etwas", "Fließtext zählt nicht", "", "## Tests", "- nicht dabei"].join("\n");
    expect(parseDeployNotes(body)).toEqual([
      { kind: "env", text: "Neue Umgebungsvariable `QUINE_REPO_URL`" },
      { kind: "restart-worker", text: "Worker neu starten" },
      { kind: "migration", text: "Migration der Datei x.json" },
      { kind: "other", text: "Sonst etwas" },
    ]);
  });

  it("auch „## Hinweise zum Deploy“, Groß-/Kleinschreibung und CRLF", () => {
    expect(parseDeployNotes("## Hinweise zum Deploy\r\n- Restart the worker\r\n")).toEqual([{ kind: "restart-worker", text: "Restart the worker" }]);
    expect(parseDeployNotes("### deploy\n- set environment variable FOO")).toEqual([{ kind: "env", text: "set environment variable FOO" }]);
  });

  it("ohne Abschnitt, leer oder null: keine Hinweise (kein Rückfall auf QUINE_*-Zeilen)", () => {
    expect(parseDeployNotes("## Änderungen\n- QUINE_FOO neu")).toEqual([]);
    expect(parseDeployNotes("")).toEqual([]);
    expect(parseDeployNotes(null)).toEqual([]);
    expect(parseDeployNotes(undefined)).toEqual([]);
    expect(parseDeployNotes("## Deploy\n")).toEqual([]);
  });

  it("begrenzt Anzahl und Länge, entfernt HTML-Klammern und Steuerzeichen", () => {
    const many = `## Deploy\n${Array.from({ length: 30 }, (_, i) => `- Punkt ${i}`).join("\n")}`;
    expect(parseDeployNotes(many)).toHaveLength(MAX_NOTES_PER_PR);
    const [long] = parseDeployNotes(`## Deploy\n- ${"x".repeat(1000)}`);
    expect(long?.text.length).toBe(MAX_NOTE_LENGTH);
    const [html] = parseDeployNotes("## Deploy\n- <script>alert(1)</script>\u0007 böse");
    expect(html?.text).toBe("scriptalert(1)/script böse");
  });
});
