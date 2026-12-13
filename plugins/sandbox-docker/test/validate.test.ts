import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SandboxError } from "../src/errors.js";
import { assertSandboxId, resourceNames, uuidv7 } from "../src/names.js";
import { normalizeAllowList, validateImage, validateMounts } from "../src/validate.js";
import { isHostAllowed, parseAllowList } from "../image/egress-proxy.mjs";
import { tempDir } from "./helpers.js";

describe("normalizeAllowList", () => {
  it("Hostnamen und Wildcards; klein geschrieben, ohne Punkt am Ende, ohne Doppelte", () => {
    expect(normalizeAllowList(["API.GitHub.com", "*.npmjs.org", "registry.npmjs.org.", "api.github.com"])).toEqual([
      "api.github.com",
      "*.npmjs.org",
      "registry.npmjs.org",
    ]);
    expect(normalizeAllowList([])).toEqual([]);
  });

  const invalid = ["*", "*.com", "1.2.3.4", "999.1.1.1", "::1", "localhost", "http://x.test", "x.test:443", "x.test/pfad", "a b.test", "", "*.*.test", "x*.test", "-x.test", "x_y.test", "ünicode.test"];
  it.each(invalid)("ungültig: %j", (entry) => {
    expect(() => normalizeAllowList([entry])).toThrow(SandboxError);
  });

  it("stimmt mit den Regeln des Egress-Proxys überein (gleiche Tabelle, gleiche Antwort)", () => {
    const candidates = [...invalid, "api.github.com", "*.npmjs.org", "example.org", "a.b.c.example.org", "*.a.b.example.org", "x.test."];
    for (const entry of candidates) {
      let inTs = true;
      let inProxy = true;
      try {
        normalizeAllowList([entry]);
      } catch {
        inTs = false;
      }
      try {
        parseAllowList([entry]);
      } catch {
        inProxy = false;
      }
      // "localhost" lässt nur der Proxy zu (Tests); das Plugin ist strenger. Sonst gleich.
      if (entry === "localhost") expect([entry, inTs, inProxy]).toEqual([entry, false, true]);
      else expect([entry, inTs]).toEqual([entry, inProxy]);
    }
    expect(isHostAllowed(parseAllowList(["*.npmjs.org"]), "registry.npmjs.org")).toBe(true);
  });
});

describe("validateImage", () => {
  it.each(["quine-sandbox:latest", "node:22", "ghcr.io/owner/image:1.2.3", "registry.example.test:5000/team/img@sha256:abc"])("gültig: %s", (i) => {
    expect(validateImage(i)).toBe(i);
  });
  it.each(["", "-x", "--privileged", "a b", "A/B:Upper Case", "x;y", "$(x)", "x\ny"])("ungültig: %j", (i) => {
    expect(() => validateImage(i)).toThrow(SandboxError);
  });
});

describe("Sandbox-IDs und Namen", () => {
  it("nur UUIDs; alle Namen leiten sich daraus ab", () => {
    const id = uuidv7();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(resourceNames(id)).toEqual({
      container: `quine-sbx-${id}`,
      proxy: `quine-sbx-${id}-proxy`,
      internalNet: `quine-sbx-${id}-int`,
      egressNet: `quine-sbx-${id}-egress`,
    });
  });
  it.each(["", "../x", "..", "a/b", "01938A00-0000-7000-8000-000000000001", "01938a00-0000-7000-8000-00000000000", "x".repeat(36), "quine-sbx-1"])("ungültige ID: %j", (id) => {
    expect(() => assertSandboxId(id)).toThrow(SandboxError);
    expect(() => resourceNames(id)).toThrow(SandboxError);
  });
  it("IDs sind zeitlich sortierbar und verschieden", () => {
    const a = uuidv7(1_000);
    const b = uuidv7(2_000);
    expect(a < b).toBe(true);
    expect(uuidv7()).not.toBe(uuidv7());
  });
});

describe("validateMounts", () => {
  function sources() {
    const dir = tempDir();
    const cred = join(dir, "cred");
    mkdirSync(cred);
    writeFileSync(join(cred, "token.json"), "{}");
    return { dir, cred };
  }

  it("normalisiert gültige Mounts; keine Mounts sind erlaubt", () => {
    const { cred } = sources();
    expect(validateMounts(undefined, [])).toEqual([]);
    expect(validateMounts([], [])).toEqual([]);
    expect(validateMounts([{ host: cred, container: "/home/agent/.claude", readOnly: true }], [])).toEqual([
      { host: cred, container: "/home/agent/.claude", readOnly: true },
    ]);
  });

  it("beschreibbar nur unter writableMountRoots (CLI-Anmeldeordner nur lesend)", () => {
    const { dir, cred } = sources();
    expect(() => validateMounts([{ host: cred, container: "/data", readOnly: false }], [])).toThrow(/beschreibbar/);
    expect(() => validateMounts([{ host: cred, container: "/data", readOnly: false }], [join(dir, "anderswo")])).toThrow(/beschreibbar/);
    expect(validateMounts([{ host: cred, container: "/data", readOnly: false }], [dir])).toHaveLength(1);
    // Ähnlicher Präfix zählt nicht als Unterordner.
    expect(() => validateMounts([{ host: cred, container: "/data", readOnly: false }], [`${dir}-x`])).toThrow(/beschreibbar/);
    // Lesend ist immer erlaubt.
    expect(validateMounts([{ host: cred, container: "/data", readOnly: true }], [])).toHaveLength(1);
  });

  it.each([
    ["relativer Host-Pfad", { host: "relativ/pfad", container: "/x", readOnly: true }],
    ["Host-Pfad mit Komma (Option einschleusen)", (c: string) => ({ host: `${c},readonly=false`, container: "/x", readOnly: true })],
    ["Host-Pfad mit Anführungszeichen", (c: string) => ({ host: `${c}"`, container: "/x", readOnly: true })],
    ["Quelle existiert nicht", (c: string) => ({ host: join(c, "gibt-es-nicht"), container: "/x", readOnly: true })],
    ["Docker-Socket", { host: "/var/run/docker.sock", container: "/x", readOnly: true }],
    ["Docker-Socket (Windows-Pipe)", { host: "\\\\.\\pipe\\docker_engine", container: "/x", readOnly: true }],
    ["Container-Pfad relativ", (c: string) => ({ host: c, container: "x", readOnly: true })],
    ["Container-Pfad /", (c: string) => ({ host: c, container: "/", readOnly: true })],
    ["Container-Pfad /workspace", (c: string) => ({ host: c, container: "/workspace", readOnly: true })],
    ["Container-Pfad unter /workspace", (c: string) => ({ host: c, container: "/workspace/sub", readOnly: true })],
    ["Container-Pfad mit ..", (c: string) => ({ host: c, container: "/a/../etc", readOnly: true })],
    ["Container-Pfad mit //", (c: string) => ({ host: c, container: "/a//b", readOnly: true })],
    ["Container-Pfad mit / am Ende", (c: string) => ({ host: c, container: "/a/", readOnly: true })],
    ["Container-Pfad mit Komma", (c: string) => ({ host: c, container: "/a,b", readOnly: true })],
    ["readOnly fehlt", (c: string) => ({ host: c, container: "/a" }) as never],
  ])("verboten: %s", (_label, make) => {
    const { cred } = sources();
    const mount = typeof make === "function" ? make(cred) : make;
    expect(() => validateMounts([mount as never], [])).toThrow(SandboxError);
  });

  describe("weitere Repos unter /workspace/<id>", () => {
    const ok = ["/workspace/api", "/workspace/a-1", `/workspace/${"a".repeat(20)}`];
    it.each(ok)("erlaubt: %s", (container) => {
      const { dir, cred } = sources();
      expect(validateMounts([{ host: cred, container, readOnly: false }], [dir])).toEqual([{ host: cred, container, readOnly: false }]);
    });

    const bad = ["/workspace", "/workspace/.git", "/workspace/Api", "/workspace/a_b", `/workspace/${"a".repeat(21)}`, "/workspace/a/b", "/workspace/../etc", "/workspace/a/", "/workspace/.x", "/workspace/"];
    it.each(bad)("verboten: %s", (container) => {
      const { dir, cred } = sources();
      expect(() => validateMounts([{ host: cred, container, readOnly: false }], [dir])).toThrow(SandboxError);
    });

    it("schreibgeschützt, Quelle außerhalb der Roots, Symlink als Quelle", () => {
      const { dir, cred } = sources();
      expect(() => validateMounts([{ host: cred, container: "/workspace/api", readOnly: true }], [dir])).toThrow(/beschreibbar/);
      expect(() => validateMounts([{ host: cred, container: "/workspace/api", readOnly: false }], [])).toThrow(/writableMountRoots/);
      expect(() => validateMounts([{ host: cred, container: "/workspace/api", readOnly: false }], [join(dir, "anderswo")])).toThrow(/writableMountRoots/);
      const link = join(dir, "link");
      symlinkSync(cred, link);
      expect(() => validateMounts([{ host: link, container: "/workspace/api", readOnly: false }], [dir])).toThrow(/Symlink/);
    });

    it("Pfad über einen Symlink-Ordner hinaus der Roots wird abgelehnt", () => {
      const { dir, cred } = sources();
      const root = join(dir, "root");
      mkdirSync(root);
      symlinkSync(dir, join(root, "aus"));
      expect(() => validateMounts([{ host: join(root, "aus", "cred"), container: "/workspace/api", readOnly: false }], [root])).toThrow(/realer Pfad/);
      expect(cred).toBeTruthy();
    });

    it("doppeltes Ziel", () => {
      const { dir, cred } = sources();
      const m = { host: cred, container: "/workspace/api", readOnly: false };
      expect(() => validateMounts([m, m], [dir])).toThrow(/doppelt/);
    });
  });

  it("doppeltes Ziel", () => {
    const { cred } = sources();
    expect(() =>
      validateMounts(
        [
          { host: cred, container: "/a", readOnly: true },
          { host: cred, container: "/a", readOnly: true },
        ],
        [],
      ),
    ).toThrow(/doppelt/);
  });
});
