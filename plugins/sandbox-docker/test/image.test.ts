import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { IMAGE_DIR } from "../src/provider.js";

/** Das Dockerfile liegt fest: Basis-Image per Digest, Agent-CLIs mit festen Versionen (Entscheidung 0008, Punkt 5). */
const dockerfile = readFileSync(join(IMAGE_DIR, "Dockerfile"), "utf8").replace(/\r\n/g, "\n");

describe("image/Dockerfile", () => {
  it("das Basis-Image ist auf einen Digest festgelegt", () => {
    const from = dockerfile.split("\n").find((l) => l.startsWith("FROM "));
    expect(from).toMatch(/^FROM node:22-bookworm-slim@sha256:[0-9a-f]{64}$/);
  });

  it("Claude Code ist auf 2.1.330 festgelegt, Codex auf eine feste Version, nichts auf latest", () => {
    expect(dockerfile).toMatch(/^ARG CLAUDE_CODE_VERSION=2\.1\.330$/m);
    expect(dockerfile).toMatch(/^ARG CODEX_VERSION=\d+\.\d+\.\d+$/m);
    expect(dockerfile).not.toMatch(/=latest\b/);
    expect(dockerfile).toContain('"@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"');
    expect(dockerfile).toContain('"@openai/codex@${CODEX_VERSION}"');
  });

  it("läuft nicht als root und kopiert den Egress-Proxy", () => {
    expect(dockerfile).toMatch(/^USER agent$/m);
    expect(dockerfile).toContain("COPY egress-proxy.mjs /opt/quine/egress-proxy.mjs");
  });
});
