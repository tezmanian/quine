import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { UpdateBanner } from "@/components/update-banner";
import { can } from "@/lib/permissions";
import type { VersionInfo } from "@/lib/types";
import { flatten } from "@/i18n/messages";
import deSystem from "@/messages/de/system.json";
import enSystem from "@/messages/en/system.json";
import { ctxDe, ctxEn } from "./helpers/i18n";

const SERVER = "a".repeat(40);
const info = (over: Partial<VersionInfo["update"]> = {}, workers: VersionInfo["workers"] = [], server: string | null = SERVER): VersionInfo => ({
  server: { sha: server },
  workers,
  update: {
    state: "behind",
    behind: 3,
    deployedSha: SERVER,
    mainSha: "b".repeat(40),
    checkedAt: "2026-12-11T10:00:00.000Z",
    commands: ["deploy/update.sh", "# oder einzeln:", "git pull", "cd deploy", "docker compose build", "docker compose up -d", "docker image prune -f"],
    changes: [
      { number: 12, title: "web: Banner <b>fett</b>", url: "https://github.com/acme/quine/pull/12", notes: [] },
      { number: 11, title: "server: Hinweis", url: "", notes: [] },
    ],
    notes: [
      { kind: "restart-worker", text: "Worker neu starten", number: 12 },
      { kind: "env", text: "Neue Umgebungsvariable QUINE_REPO_URL", number: 11 },
    ],
    ...over,
  },
});
const render = (i: VersionInfo | undefined, ctx = ctxDe) => renderToStaticMarkup(<UpdateBanner info={i} t={ctx.t} format={ctx.format} />);

describe("UpdateBanner", () => {
  it("Titel mit Pluralform in beiden Sprachen", () => {
    expect(render(info({ behind: 1 }))).toContain("1 Änderung seit dem Deploy");
    expect(render(info({ behind: 3 }))).toContain("3 Änderungen seit dem Deploy");
    expect(render(info({ behind: 1 }), ctxEn)).toContain("1 change since the deploy");
    expect(render(info({ behind: 3 }), ctxEn)).toContain("3 changes since the deploy");
  });

  it("listet die PRs: Link nur mit https-Adresse, Titel als reiner Text (kein HTML)", () => {
    const html = render(info());
    expect(html).toContain('href="https://github.com/acme/quine/pull/12"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("#12 web: Banner &lt;b&gt;fett&lt;/b&gt;");
    expect(html).not.toContain("<b>fett</b>");
    expect(html.match(/<a /g)).toHaveLength(1); // #11 hat keine Adresse
    expect(html).toContain("#11 server: Hinweis");
  });

  it("zeigt Hinweise nach Art (Umgebungsvariable vor Worker neu starten)", () => {
    const html = render(info());
    expect(html).toContain("Umgebungsvariable:");
    expect(html).toContain("Worker neu starten:");
    expect(html.indexOf("Neue Umgebungsvariable QUINE_REPO_URL")).toBeLessThan(html.indexOf('data-kind="restart-worker"'));
    expect(html).toContain("aus #11");
  });

  it("zeigt die Befehle in einem Codeblock", () => {
    const html = render(info());
    expect(html).toMatch(/<pre[^>]*data-testid="update-commands"[^>]*><code>deploy\/update.sh\n# oder einzeln:\ngit pull\ncd deploy\ndocker compose build\ndocker compose up -d\ndocker image prune -f<\/code><\/pre>/);
  });

  it("markiert Worker mit abweichendem Stand; unbekannter Stand zählt nicht", () => {
    const html = render(info({}, [
      { workerId: "w-alt", sha: null, matchesServer: null },
      { workerId: "w-gleich", sha: SERVER, matchesServer: true },
      { workerId: "w-anders", sha: "c".repeat(40), matchesServer: false },
    ]));
    expect(html).toContain("Worker w-anders: ccccccc (Server: aaaaaaa)");
    expect(html).not.toContain("w-alt");
    expect(html).not.toContain("w-gleich");
  });

  it("nur Abweichung der Worker, sonst aktuell: Banner nur mit dem Worker-Hinweis", () => {
    const html = render(info({ state: "current", behind: 0, changes: [], notes: [] }, [{ workerId: "w1", sha: "c".repeat(40), matchesServer: false }]), ctxEn);
    expect(html).toContain("Server and workers run different versions");
    expect(html).not.toContain("since the deploy");
  });

  it("aktuell, nicht konfiguriert oder keine Daten: nichts", () => {
    expect(render(info({ state: "current", behind: 0, changes: [], notes: [] }))).toBe("");
    expect(render(info({ state: "not-configured", behind: 0, changes: [], notes: [] }))).toBe("");
    expect(render(undefined)).toBe("");
  });

  it("Stand unbekannt statt eines Vergleichs", () => {
    const html = render(info({ state: "unknown", reason: "no-build-sha", behind: 0, changes: [], notes: [], deployedSha: undefined }, [], null));
    expect(html).toContain("Stand unbekannt");
    expect(html).not.toContain("seit dem Deploy");
    expect(render(info({ state: "unknown", reason: "no-build-sha", behind: 0, changes: [], notes: [] }, [], null), ctxEn)).toContain("Version unknown");
  });

  it("nicht prüfbar und Fehler der Prüfung", () => {
    expect(render(info({ state: "unknown", reason: "unsupported", behind: 0, changes: [], notes: [] }))).toContain("Nicht prüfbar");
    expect(render(info({ state: "unknown", reason: "error", error: "HTTP 403", behind: 0, changes: [], notes: [] }))).toContain("fehlgeschlagen: HTTP 403");
  });

  it("divergent: kein Befehlsblock, Hinweis auf den Stand", () => {
    const html = render(info({ state: "diverged" }));
    expect(html).toContain("weicht von main ab");
    expect(html).not.toContain("update-commands");
  });

  it("Schließen-Knopf vorhanden", () => {
    expect(render(info())).toContain("Hinweis schließen");
  });
});

describe("Nichts für Nicht-Admins", () => {
  it("viewSystem ist nur mit actions.viewSystem === true erlaubt (das Layout fragt sonst gar nicht ab)", () => {
    expect(can({ actions: { viewSystem: true } }, "viewSystem")).toBe(true);
    expect(can({ actions: { viewSystem: false } }, "viewSystem")).toBe(false);
    expect(can({ actions: { createTask: true } }, "viewSystem")).toBe(false);
    expect(can(undefined, "viewSystem")).toBe(false);
  });
});

describe("system.json", () => {
  it("de und en haben dieselben Schlüssel und Platzhalter", () => {
    const de = flatten(deSystem as Parameters<typeof flatten>[0]);
    const en = flatten(enSystem as Parameters<typeof flatten>[0]);
    expect(Object.keys(en).sort()).toEqual(Object.keys(de).sort());
    const ph = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const k of Object.keys(de)) expect(ph(en[k] ?? ""), k).toEqual(ph(de[k] ?? ""));
  });
});
