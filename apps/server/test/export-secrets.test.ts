import { describe, expect, it } from "vitest";
import { secretsOf as workerSecretsOf } from "../../worker/src/push.js";
import {
  MIN_JSON_VALUE_LENGTH as WORKER_MIN_JSON,
  MIN_SECRET_LENGTH as WORKER_MIN,
  buildKnownSecrets,
  encodingsOf as workerEncodingsOf,
  jsonStringValuesOf as workerJsonStringValuesOf,
} from "../../worker/src/secrets.js";
import { redactText } from "../src/audit-log.js";
import { redact } from "../src/notification-format.js";
import {
  MIN_JSON_VALUE_LENGTH,
  MIN_SECRET_LENGTH,
  SecretScan,
  buildNamedSecrets,
  encodingsOf,
  jsonStringValuesOf,
  maskingValuesOf,
  secretsOf,
} from "../src/transfer/secrets.js";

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

describe("Einzelwerte aus JSON-Secrets wie im Worker (#408)", () => {
  // Beispielwerte nur zur Laufzeit zusammengesetzt, nie als Literal.
  const tok = (prefix: string, n: number): string => prefix + "Ab3".repeat(Math.ceil(n / 3)).slice(0, n - prefix.length);
  const nested = (depth: number): string => {
    let node: unknown = tok("deep_", 20);
    for (let i = 0; i < depth; i++) node = { n: node };
    return JSON.stringify(node);
  };
  const many = JSON.stringify(Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`k${i}`, tok(`v${i}_`, 20)])));
  const cases: Record<string, string> = {
    objekt: JSON.stringify({ refresh_token: tok("rt_", 30), access_token: tok("at_", 24), kurz: tok("x", 15) }),
    verschachtelt: JSON.stringify({ a: { b: [tok("n1_", 18), { c: tok("n2_", 40) }] }, [tok("key_", 30)]: 1 }),
    schwelle15: JSON.stringify({ a: tok("s", 15) }),
    schwelle16: JSON.stringify({ a: tok("s", 16) }),
    duplikate: JSON.stringify({ a: tok("d_", 20), b: tok("d_", 20) }),
    zahlen: JSON.stringify({ a: 12345678901234567890, b: null, c: true }),
    array: JSON.stringify([tok("arr_", 30)]),
    skalar: JSON.stringify(tok("sk_", 30)),
    kaputt: '{"a": "' + tok("bad_", 30),
    leer: "",
    zweihundert: many,
    tiefe16: nested(15),
    tiefe17: nested(17),
    tiefe18: nested(18),
  };

  it("jsonStringValuesOf und MIN_JSON_VALUE_LENGTH entsprechen dem Worker", () => {
    expect(MIN_JSON_VALUE_LENGTH).toBe(WORKER_MIN_JSON);
    for (const [name, raw] of Object.entries(cases)) expect(jsonStringValuesOf(raw), name).toEqual(workerJsonStringValuesOf(raw));
    expect(jsonStringValuesOf(cases.zweihundert as string)).toHaveLength(200);
    expect(jsonStringValuesOf(cases.schwelle15 as string)).toEqual([]);
    expect(jsonStringValuesOf(cases.schwelle16 as string)).toHaveLength(1);
  });

  it("buildNamedSecrets bildet dieselben Formen wie buildKnownSecrets (außer der JSON-Escape-Zusatzform)", async () => {
    for (const [name, raw] of Object.entries(cases)) {
      if (raw === "") continue;
      const worker = await buildKnownSecrets({ secretNames: ["J"], source: () => raw });
      const mine = buildNamedSecrets([{ name: "J", value: raw }]);
      expect(mine.map((s) => s.name), name).toEqual(worker.map((s) => s.name));
      for (const [i, w] of worker.entries()) {
        const m = mine[i]?.values ?? [];
        expect(m.slice(0, w.values.length), name).toEqual(w.values);
        const extra = new Set(w.values.map((v) => JSON.stringify(v).slice(1, -1)));
        for (const e of m.slice(w.values.length)) expect(extra.has(e), name).toBe(true);
      }
    }
  });

  it("erkennt in der Exportdatei nur den refresh_token eines JSON-Secrets und nennt nur den Namen", () => {
    const refresh = tok("rt_", 40);
    const raw = JSON.stringify({ auth_mode: "chatgpt", tokens: { refresh_token: refresh, id_token: tok("id_", 50) } });
    const known = buildNamedSecrets([{ name: "CODEX_AUTH_JSON", value: raw }]);
    const scan = new SecretScan(known);
    scan.feed(JSON.stringify({ note: `x ${refresh} y` }));
    expect(scan.names()).toEqual(["CODEX_AUTH_JSON"]);
    expect(JSON.stringify(scan.names())).not.toContain(refresh);
    const other = new SecretScan(known);
    other.feed(JSON.stringify({ note: "auth_mode chatgpt" }));
    expect(other.names()).toEqual([]);
  });

  it("maskingValuesOf: Server-Maskierung schwärzt den refresh_token allein", () => {
    const refresh = tok("rt_", 40);
    const raw = JSON.stringify({ tokens: { refresh_token: refresh } });
    const values = maskingValuesOf(raw);
    expect(values).toEqual([raw, refresh]);
    const text = `Fehler mit ${refresh} im Text`;
    for (const out of [redactText(text, values), redact(text, values)]) {
      expect(out).not.toContain(refresh);
      expect(out).toContain("Fehler");
    }
    expect(maskingValuesOf("kein json wert")).toEqual(["kein json wert"]);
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
