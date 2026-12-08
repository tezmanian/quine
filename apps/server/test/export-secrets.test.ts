import { describe, expect, it } from "vitest";
import { secretsOf as workerSecretsOf } from "../../worker/src/push.js";
import { MIN_SECRET_LENGTH as WORKER_MIN, buildKnownSecrets, encodingsOf as workerEncodingsOf } from "../../worker/src/secrets.js";
import { MIN_SECRET_LENGTH, SecretScan, buildNamedSecrets, encodingsOf, secretsOf } from "../src/transfer/secrets.js";

describe("Secret-Formen wie im Worker", () => {
  const samples = ["abcdefgh", "Bearer abcdefghij1234", `Basic ${Buffer.from("user:pw-token-xyz").toString("base64")}`, "kurz", "ghp_0123456789abcdef", "mit Leerzeichen und Ende12345"];

  it("secretsOf liefert dieselben Formen in derselben Reihenfolge", () => {
    for (const value of samples) expect(secretsOf({ X: value }), value).toEqual(workerSecretsOf({ X: value }));
    expect(MIN_SECRET_LENGTH).toBe(WORKER_MIN);
  });

  it("buildNamedSecrets (ohne die JSON-Form) entspricht buildKnownSecrets des Workers", async () => {
    const worker = await buildKnownSecrets({ secretNames: ["A", "B", "C"], source: (n) => ({ A: samples[1], B: samples[2], C: "kurz" })[n] });
    const mine = buildNamedSecrets([
      { name: "A", value: samples[1] as string },
      { name: "B", value: samples[2] as string },
      { name: "C", value: "kurz" },
    ]);
    expect(mine).toEqual(worker); // keine Zeichen, die JSON maskiert, also keine zusätzliche Form
  });

  it("Werte unter 8 Zeichen werden ignoriert und einmal ohne Wert gewarnt", () => {
    const warnings: unknown[] = [];
    const out = buildNamedSecrets([{ name: "KURZ", value: "abc1234" }, { name: "KURZ", value: "abc1234" }], { warn: (...a) => warnings.push(a) });
    expect(out).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(JSON.stringify(warnings)).not.toContain("abc1234");
  });

  it("encodingsOf liefert dieselben Kodierungen wie im Worker (#66)", () => {
    for (const value of [...samples, "tok_Geheim-4f1c9a7e/2b+6d?x", 'mit"Anführung\\und/Strich+']) expect(encodingsOf(value), value).toEqual(workerEncodingsOf(value));
  });

  it("findet hex-, URL- und Base64-kodierte Werte in der Datei", () => {
    const value = "tok_Geheim-4f1c9a7e/2b+6d?x";
    const known = buildNamedSecrets([{ name: "G", value }]);
    const samplesEncoded = [Buffer.from(value).toString("hex"), encodeURIComponent(value), Buffer.from(`ab${value}!!`).toString("base64")];
    for (const text of samplesEncoded) {
      const scan = new SecretScan(known);
      scan.feed(JSON.stringify({ note: `x ${text} y` }));
      expect(scan.names(), text).toEqual(["G"]);
    }
  });

  it("nimmt die in JSON maskierte Form mit", () => {
    const [s] = buildNamedSecrets([{ name: "X", value: 'ab"cd\\efgh' }]);
    expect(s?.values).toContain('ab\\"cd\\\\efgh');
  });
});

describe("SecretScan", () => {
  const known = buildNamedSecrets([{ name: "GEHEIM", value: "super-geheimer-wert-1234" }]);
  const text = `${"x".repeat(50)}super-geheimer-wert-1234${"y".repeat(50)}`;

  it("findet einen Treffer an jeder Blockgrenze", () => {
    for (let cut = 1; cut < text.length; cut++) {
      const scan = new SecretScan(known);
      scan.feed(text.slice(0, cut));
      scan.feed(text.slice(cut));
      expect(scan.names(), `Schnitt bei ${cut}`).toEqual(["GEHEIM"]);
    }
  });

  it("findet einen Treffer, der über drei kleine Blöcke geht, und meldet ohne Treffer nichts", () => {
    const scan = new SecretScan(known);
    for (let i = 0; i < text.length; i += 7) scan.feed(Buffer.from(text.slice(i, i + 7)));
    expect(scan.names()).toEqual(["GEHEIM"]);
    const clean = new SecretScan(known);
    clean.feed("nichts super-geheimer-wert-123");
    clean.feed("5 zu sehen");
    expect(clean.names()).toEqual([]);
  });
});
