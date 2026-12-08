import { encodingsOf } from "../src/secrets.js";

/** Ein erfundener Wert mit `+`, `/` und `-`, damit URL- und Base64-Formen sich unterscheiden. Kein echtes Secret. */
export const VALUE = "tok_Geheim-4f1c9a7e/2b+6d?x";

/** Die Formen des Werts, wie sie in Dateien stehen können; Schlüssel = Name der Kodierung */
export function encodedSamples(value: string = VALUE): Record<string, string> {
  const embed = (prefix: string): string => Buffer.from(`${prefix}${value}!!`).toString("base64");
  const hex = Buffer.from(value).toString("hex");
  return {
    "Hex klein": `key=${hex}\n`,
    "Hex groß": `key=${hex.toUpperCase()}\n`,
    URL: `?token=${encodeURIComponent(value)}&x=1\n`,
    "URL vollständig": `?token=${[...Buffer.from(value)].map((b) => `%${b.toString(16).padStart(2, "0")}`).join("")}\n`,
    "Base64 Versatz 0": `${embed("")}\n`,
    "Base64 Versatz 1": `${embed("a")}\n`,
    "Base64 Versatz 2": `${embed("ab")}\n`,
    "Base64 Versatz 3": `${embed("abc")}\n`,
    JSON: JSON.stringify({ note: `x"${value}"\\` }) + "\n",
  };
}

/** Beispiele für die Muster; aus Teilen zusammengesetzt, damit keine echt aussehenden Tokens im Repo stehen. */
export const PATTERN_SAMPLES: Record<string, string> = {
  "GitHub-Token (ghp_)": `ghp_${"a1B2".repeat(9)}`,
  "GitHub-Token (gho_)": `gho_${"a1B2".repeat(9)}`,
  "GitHub-Token (ghu_)": `ghu_${"a1B2".repeat(9)}`,
  "GitHub-Token (ghs_)": `ghs_${"a1B2".repeat(9)}`,
  "GitHub-Token (ghr_)": `ghr_${"a1B2".repeat(9)}`,
  "GitHub-Token (github_pat_)": `github_pat_${"a1B2_".repeat(10)}`,
  "Anthropic-Schlüssel (sk-ant-)": `sk-ant-api03-${"aB1-".repeat(10)}`,
  "AWS-Zugangsschlüssel (AKIA)": `AKIA${"ABCD1234".repeat(2)}`,
  "AWS-Zugangsschlüssel (ASIA)": `ASIA${"ABCD1234".repeat(2)}`,
  "Privater Schlüssel (PRIVATE KEY)": `-----BEGIN RSA PRIVATE KEY-----\n${"MIIEowIBAAKCAQEA".repeat(4)}\n-----END RSA PRIVATE KEY-----`,
};

export const knownValue = [{ name: "MEIN_SECRET", values: encodingsOf(VALUE) }];
