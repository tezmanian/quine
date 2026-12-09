import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { IMAGE_DIR, IMAGE_REVISION, IMAGE_REVISION_LABEL } from "../src/provider.js";

/** Das Dockerfile liegt fest: Basis-Image per Digest, Agent-CLIs mit festen Versionen (Entscheidung 0008, Punkt 5). */
const dockerfile = readFileSync(join(IMAGE_DIR, "Dockerfile"), "utf8").replace(/\r\n/g, "\n");

describe("image/Dockerfile", () => {
  it("jede Quelle eines COPY ist im Build-Kontext (.dockerignore lässt sie zu)", () => {
    // .dockerignore schließt alles aus (`*`) und lässt einzelne Dateien mit `!` zu; fehlt eine, scheitert der Bau sofort.
    const allowed = readFileSync(join(IMAGE_DIR, ".dockerignore"), "utf8")
      .split(/\r?\n/)
      .filter((l) => l.startsWith("!"))
      .map((l) => l.slice(1).trim());
    const sources = [...dockerfile.matchAll(/^COPY\s+(?:--\S+\s+)*(.+)\s+\S+$/gm)].flatMap((m) => (m[1] ?? "").trim().split(/\s+/));
    expect(sources.length).toBeGreaterThan(0);
    for (const src of sources) expect(allowed, src).toContain(src);
  });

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

describe("image/Dockerfile: pnpm", () => {
  const rootPkg = JSON.parse(readFileSync(join(IMAGE_DIR, "..", "..", "..", "package.json"), "utf8")) as { packageManager: string };
  const version = /^pnpm@(\d+\.\d+\.\d+)$/.exec(rootPkg.packageManager)?.[1];

  it("die pnpm-Version entspricht packageManager der Wurzel-package.json", () => {
    expect(version).toBeDefined();
    expect(dockerfile).toContain(`ARG PNPM_VERSION=${version}\n`);
  });

  it("pnpm wird beim Bauen per corepack vorbereitet; COREPACK_HOME liegt außerhalb von HOME, vor USER agent", () => {
    expect(dockerfile).toContain("corepack enable");
    expect(dockerfile).toContain("corepack prepare pnpm@${PNPM_VERSION} --activate");
    expect(dockerfile).toMatch(/^ENV COREPACK_HOME=\/opt\/corepack$/m);
    expect(dockerfile.indexOf("corepack prepare")).toBeLessThan(dockerfile.indexOf("USER agent"));
  });
});

describe("image/Dockerfile: Playwright", () => {
  const web = JSON.parse(readFileSync(join(IMAGE_DIR, "..", "..", "..", "apps", "web", "package.json"), "utf8")) as { devDependencies?: Record<string, string>; dependencies?: Record<string, string> };
  const range = web.devDependencies?.["@playwright/test"] ?? web.dependencies?.["@playwright/test"];
  const lock = readFileSync(join(IMAGE_DIR, "..", "..", "..", "pnpm-lock.yaml"), "utf8");
  const locked = /^ {2}'@playwright\/test@(\d+\.\d+\.\d+)':$/m.exec(lock)?.[1];
  const pinned = /^ARG PLAYWRIGHT_VERSION=(\d+\.\d+\.\d+)$/m.exec(dockerfile)?.[1];
  const runs = dockerfile.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");

  it("PLAYWRIGHT_VERSION ist fest und gleich der Version von @playwright/test im Lockfile (und passt zur Spanne in apps/web)", () => {
    expect(range).toBeDefined();
    expect(locked).toBeDefined();
    expect(pinned).toBe(locked);
    const [major, minor] = (pinned ?? "").split(".");
    expect(range).toMatch(new RegExp(`^\\^${major}\\.${minor}\\.`));
  });

  it("Browser beim Bauen in festen Pfad, vor USER agent, ohne --no-sandbox und ohne latest", () => {
    expect(runs).toMatch(/^ENV PLAYWRIGHT_BROWSERS_PATH=\/opt\/playwright\b/m);
    expect(runs).toContain('npm install -g "playwright@${PLAYWRIGHT_VERSION}"');
    expect(runs).toContain("playwright install chromium --with-deps");
    expect(runs).toContain("chmod -R a+rX /opt/playwright");
    expect(dockerfile.indexOf("playwright install chromium --with-deps")).toBeLessThan(dockerfile.indexOf("USER agent"));
    expect(runs).not.toContain("--no-sandbox");
    expect(runs).not.toMatch(/playwright@latest/);
  });

  it("selftest.sh liegt im Image und prüft Version und Minimal-Seite", () => {
    const selftest = readFileSync(join(IMAGE_DIR, "selftest.sh"), "utf8");
    expect(dockerfile).toContain("COPY selftest.sh /opt/quine/selftest.sh");
    expect(selftest).toContain("playwright --version");
    expect(selftest).toContain("PLAYWRIGHT_VERSION");
    expect(selftest).toContain("data:text/html");
    expect(selftest).toContain("chromium.launch()");
    expect(selftest).toContain("exit 1");
    expect(selftest).not.toContain("--no-sandbox");
  });
});

describe("image/Dockerfile: Stand des Images", () => {
  it("Label quine.image.version aus ARG IMAGE_VERSION, gleich IMAGE_REVISION des Plugins", () => {
    expect(IMAGE_REVISION_LABEL).toBe("quine.image.version");
    expect(dockerfile).toContain(`ARG IMAGE_VERSION=${IMAGE_REVISION}\n`);
    expect(dockerfile).toContain('LABEL quine.image.version="${IMAGE_VERSION}"');
  });
});
