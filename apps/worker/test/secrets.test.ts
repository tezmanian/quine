import { describe, expect, it } from "vitest";
import { authSecrets, buildKnownSecrets, findSecret } from "../src/index.js";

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
