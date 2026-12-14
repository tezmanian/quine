import { describe, expect, it } from "vitest";
import { authSecrets, buildKnownSecrets, findSecret, scrubSecrets } from "../src/index.js";
import { encodingsOf, jsonStringValuesOf, parsePatternMode, scanForSecrets } from "../src/secrets.js";
import { PATTERN_SAMPLES, VALUE, encodedSamples, knownValue } from "./secret-samples.js";

const b64 = (s: string): string => Buffer.from(s).toString("base64");

describe("buildKnownSecrets", () => {
  it("sammelt gitAuth, Plugin-Secrets und Worker-Token mit allen Formen; fehlende werden übersprungen", async () => {
    const header = `AUTHORIZATION: basic ${b64("x-access-token:ghs_dummyTokenValue01")}`;
    const known = await buildKnownSecrets({
      secretNames: ["CLAUDE_CODE_OAUTH_TOKEN", "GITHUB_TOKEN", "FEHLT"],
      source: (n) => ({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-dummy-agent-0001", GITHUB_TOKEN: "ghp_dummyGithubToken02" })[n],
      workerToken: "worker-token-dummy-0002",
      auth: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: header },
    });
    expect(known.map((k) => k.name)).toEqual(["GIT_CONFIG_VALUE_0", "CLAUDE_CODE_OAUTH_TOKEN", "GITHUB_TOKEN", "QUINE_WORKER_TOKEN"]);
    const git = known[0]!;
    expect(git.values).toContain(header);
    expect(git.values).toContain("ghs_dummyTokenValue01"); // Teil nach dem Doppelpunkt
    expect(git.values).toContain(b64("x-access-token:ghs_dummyTokenValue01")); // Base64-Inhalt
    expect(findSecret("x " + b64("x-access-token:ghs_dummyTokenValue01"), known)).toBe("GIT_CONFIG_VALUE_0");
  });

  it("Werte unter 8 Zeichen werden ignoriert und je Name einmal ohne Wert gewarnt", async () => {
    const warnings: string[] = [];
    const log = { warn: (m: string, d?: unknown) => warnings.push(m + JSON.stringify(d)) };
    const args = { secretNames: ["KURZ", "KURZ"], source: () => "kurz123", workerToken: "abc", log };
    const known = await buildKnownSecrets(args);
    expect(known).toEqual([]);
    expect(warnings).toHaveLength(2); // KURZ (einmal trotz doppelter Nennung) und QUINE_WORKER_TOKEN
    expect(warnings.join()).toContain("KURZ");
    expect(warnings.join()).not.toContain("kurz123");
  });

  it("authSecrets ignoriert Konfigurationsschlüssel von Git", () => {
    expect(authSecrets({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraheader", GIT_TERMINAL_PROMPT: "0" })).toEqual([]);
  });
});

describe("findSecret", () => {
  const known = [{ name: "S", values: ["geheim-wert-123"] }];
  it("findet Treffer in Buffer, Binärdaten und String; sonst undefined", () => {
    expect(findSecret(Buffer.concat([Buffer.from([0, 255, 1]), Buffer.from("geheim-wert-123"), Buffer.from([0])]), known)).toBe("S");
    expect(findSecret("a geheim-wert-123 b", known)).toBe("S");
    expect(findSecret(Buffer.from([0, 1, 2]), known)).toBeUndefined();
  });
});

describe("encodingsOf", () => {
  it("liefert Wert, Hex (klein/groß), URL, Base64 (Versatz 0/1/2, auch base64url) und JSON-Escape; verwirft Kurzes und Doppeltes", () => {
    const forms = encodingsOf(VALUE);
    expect(forms).toContain(VALUE);
    expect(forms).toContain(Buffer.from(VALUE).toString("hex"));
    expect(forms).toContain(Buffer.from(VALUE).toString("hex").toUpperCase());
    expect(forms).toContain(encodeURIComponent(VALUE));
    expect(new Set(forms).size).toBe(forms.length);
    expect(forms.every((f) => f.length >= 8)).toBe(true);
    expect(encodingsOf("kurz")).not.toContain("kurz"); // der Wert selbst unter 8 Zeichen entfällt; Formen werden nur für Werte ab 8 Zeichen gebildet (buildKnownSecrets)
  });

  it("JSON-Escape nur, wenn er sich vom Wert unterscheidet", () => {
    expect(encodingsOf('abc"defghij\\k')).toContain('abc\\"defghij\\\\k');
    expect(encodingsOf("abcdefghijkl").filter((f) => f === "abcdefghijkl")).toHaveLength(1);
  });
});

describe("Kodierungen im Fund: je Form ein Treffer mit dem richtigen Namen, nie der Wert im Ergebnis", () => {
  for (const [name, text] of Object.entries(encodedSamples())) {
    it(name, async () => {
      const known = await buildKnownSecrets({ secretNames: ["MEIN_SECRET"], source: () => VALUE });
      expect(findSecret(text, known)).toBe("MEIN_SECRET");
      const scanned = scanForSecrets(Buffer.from(text), known, "block");
      expect(scanned.known).toBe("MEIN_SECRET");
      expect(JSON.stringify(scanned)).not.toContain(VALUE);
    });
  }

  it("Base64 mitten in einer Datei in allen Ausrichtungen (Präfix 0 bis 5, Suffix 0 bis 3 Zeichen)", () => {
    for (let p = 0; p <= 5; p++) {
      for (let s = 0; s <= 3; s++) {
        const text = Buffer.from(`${"x".repeat(p)}${VALUE}${"y".repeat(s)}`).toString("base64");
        expect(findSecret(text, knownValue), `Präfix ${p}, Suffix ${s}`).toBe("MEIN_SECRET");
      }
    }
  });

  it("base64url wird erkannt", () => {
    const text = Buffer.from(`xx${VALUE}`).toString("base64url");
    expect(findSecret(text, knownValue)).toBe("MEIN_SECRET");
  });

  it("harmloser Text und Werte unter 8 Zeichen: kein Treffer", async () => {
    expect(findSecret("nichts Geheimes, auch nicht tok_Geheim", knownValue)).toBeUndefined();
    const known = await buildKnownSecrets({ secretNames: ["KURZ"], source: () => "kurz123" });
    expect(known).toEqual([]);
    expect(findSecret("kurz123", known)).toBeUndefined();
  });
});

describe("Muster ohne bekannten Wert (scanForSecrets)", () => {
  for (const [name, sample] of Object.entries(PATTERN_SAMPLES)) {
    it(`${name}: Treffer bei warn und block, nicht bei off; das Ergebnis enthält nur den Namen`, () => {
      const data = Buffer.from(`config\n+token = "${sample}"\nende\n`);
      for (const mode of ["warn", "block"] as const) {
        const result = scanForSecrets(data, [], mode);
        expect(result.patterns).toEqual([name]);
        expect(JSON.stringify(result)).not.toContain(sample);
      }
      expect(scanForSecrets(data, [], "off")).toEqual({ patterns: [] });
    });
  }

  it("kein Fehlalarm bei kurzen Präfixen, Erwähnungen und gewöhnlichem Text", () => {
    const harmless = [
      "ghp_ kurz",
      "ghp_abc123",
      "github_pat_ ist der Präfix",
      "sk-ant- ist der Anfang",
      "AKIA1234",
      "xAKIAABCD1234ABCD1234",
      "AKIAABCD1234ABCD12345678", // zu lang
      "-----BEGIN RSA PRIVATE KEY----- steht in der Dokumentation",
      "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "const x = 1; // normaler Code",
    ];
    for (const text of harmless) expect(scanForSecrets(text, [], "block").patterns, text).toEqual([]);
  });

  it("bekannter Wert und Muster zusammen: beides im Ergebnis", () => {
    const result = scanForSecrets(`${VALUE} ${PATTERN_SAMPLES["GitHub-Token (ghp_)"]}`, knownValue, "block");
    expect(result).toEqual({ known: "MEIN_SECRET", patterns: ["GitHub-Token (ghp_)"] });
  });

  it("Treffer an der Grenze großer Daten wird nicht übersehen (Fenster mit Überlappung)", () => {
    const pad = Buffer.alloc(8 * 1024 * 1024 - 10, "a");
    const data = Buffer.concat([pad, Buffer.from(` ${PATTERN_SAMPLES["GitHub-Token (ghp_)"]} `)]);
    expect(scanForSecrets(data, [], "block").patterns).toEqual(["GitHub-Token (ghp_)"]);
  });

  it("parsePatternMode: ungültige Werte gelten als block", () => {
    expect(parsePatternMode("warn")).toBe("warn");
    expect(parsePatternMode("off")).toBe("off");
    expect(parsePatternMode("irgendwas")).toBe("block");
    expect(parsePatternMode(undefined)).toBe("block");
  });
});

describe("Einzelwerte aus JSON-Secrets", () => {
  // Beispielwerte nur zur Laufzeit zusammengesetzt (kein Token-Literal)
  const refresh = ["rt", "Zufall".repeat(4), "7x"].join("-");
  const access = ["at", "Anderer".repeat(3), "9y"].join("/");
  const json = JSON.stringify({ tokens: { refresh_token: refresh, access_token: access, list: [{ deep: "tief-".repeat(4) }] }, kurz: "zu-kurz", n: 5, "schluessel-schluessel-schluessel": 1 });
  const build = async (raw: string) => buildKnownSecrets({ secretNames: ["CODEX_AUTH_JSON"], source: () => raw });

  it("(a)(b)(c) blockiert Einzelwerte, nennt nur den Namen", async () => {
    const known = await build(json);
    for (const v of [refresh, access]) {
      const result = scanForSecrets(`diff: ${v}\n`, known, "off");
      expect(result.known).toBe("CODEX_AUTH_JSON");
      expect(JSON.stringify(result)).not.toContain(v);
    }
    expect(findSecret(`x ${refresh} y`, known)).toBe("CODEX_AUTH_JSON");
  });

  it("(d) kurze Werte und Schlüssel lösen nichts aus", async () => {
    const known = await build(json);
    expect(findSecret("zu-kurz schluessel-schluessel-schluessel", known)).toBeUndefined();
  });

  it("(e) verschachtelte Objekte und Arrays", async () => {
    const known = await build(json);
    expect(findSecret("tief-tief-tief-tief-", known)).toBe("CODEX_AUTH_JSON");
  });

  it("(f) Kodierungen eines Einzelwerts", async () => {
    const known = await build(json);
    const hex = Buffer.from(refresh).toString("hex");
    expect(findSecret(`k=${hex}`, known)).toBe("CODEX_AUTH_JSON");
    expect(findSecret(`k=${encodeURIComponent(access)}`, known)).toBe("CODEX_AUTH_JSON");
    expect(findSecret(`k=${Buffer.from(`abc${access}`).toString("base64")}`, known)).toBe("CODEX_AUTH_JSON");
  });

  it("(g) Nicht-Objekt-JSON und kaputtes JSON leiten nichts ab", async () => {
    expect(jsonStringValuesOf(JSON.stringify([refresh, access]))).toEqual([]);
    expect(jsonStringValuesOf("12345678901234567890")).toEqual([]);
    expect(jsonStringValuesOf(JSON.stringify(refresh))).toEqual([]);
    expect(jsonStringValuesOf(`{"a": "${refresh}`)).toEqual([]);
    expect(jsonStringValuesOf(json)).toEqual(expect.arrayContaining([refresh, access]));
  });

  it("begrenzt Anzahl und Tiefe", () => {
    const many = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`k${i}`, `wert-nummer-${String(i).padStart(6, "0")}`]));
    expect(jsonStringValuesOf(JSON.stringify(many)).length).toBe(200);
    let deep: unknown = "sehr-tiefer-wert-1234567";
    for (let i = 0; i < 30; i++) deep = { a: deep };
    expect(jsonStringValuesOf(JSON.stringify(deep))).toEqual([]);
  });

  it("(h) Maskierung nutzt dieselben Werte", async () => {
    const values = (await build(json)).flatMap((k) => k.values);
    expect(scrubSecrets(`Token ${refresh} Ende`, values)).not.toContain(refresh);
    expect(scrubSecrets(JSON.stringify({ cmd: access }), values)).not.toContain(access);
  });

  it("(i) Nicht-JSON-Secret bleibt unverändert", async () => {
    const known = await build("sk-ant-oat-dummy-agent-0001");
    expect(known[0]!.values).toContain("sk-ant-oat-dummy-agent-0001");
    expect(findSecret("nichts", known)).toBeUndefined();
  });

  it("authSecrets leitet ebenfalls ab", () => {
    expect(findSecret(refresh, authSecrets({ CODEX_AUTH_JSON: json }))).toBe("CODEX_AUTH_JSON");
  });
});
