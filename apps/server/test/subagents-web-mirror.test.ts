import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAX_SUBAGENTS, SUBAGENT_ROLES } from "../src/agents.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const source = readFileSync(resolve(root, "apps/web/src/lib/agents.ts"), "utf8");

function webRoles(): string[] {
  const match = /export const SUBAGENT_ROLES[^=]*=\s*\[((?:\s*"[a-z-]+",)+)\s*\];/.exec(source);
  if (!match) throw new Error('SUBAGENT_ROLES in apps/web/src/lib/agents.ts nicht gefunden (erwartet: ein Eintrag je Zeile, mit Hochkomma und Komma)');
  return [...match[1]!.matchAll(/"([a-z-]+)"/g)].map((m) => m[1] as string);
}

function webMax(): number {
  const match = /export const MAX_SUBAGENTS\s*=\s*(\d+);/.exec(source);
  if (!match) throw new Error("MAX_SUBAGENTS in apps/web/src/lib/agents.ts nicht gefunden");
  return Number(match[1]);
}

describe("Subagents: Web und Server gleich", () => {
  it("Rollenliste gleich", () => {
    const web = webRoles();
    const server = [...SUBAGENT_ROLES] as string[];
    expect({ missing: server.filter((r) => !web.includes(r)), extra: web.filter((r) => !server.includes(r)) }).toEqual({ missing: [], extra: [] });
  });
  it("Obergrenze gleich", () => {
    expect(webMax()).toBe(MAX_SUBAGENTS);
  });
  it("Listen alphabetisch", () => {
    const web = webRoles();
    expect(web).toEqual([...web].sort());
    expect([...SUBAGENT_ROLES]).toEqual([...SUBAGENT_ROLES].sort());
  });
});
