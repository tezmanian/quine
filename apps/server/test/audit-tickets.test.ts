import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SYSTEM_AUDIT_ACTOR } from "../src/audit-log.js";
import type { Finding } from "../src/audit-parsers.js";
import {
  AuditTickets,
  FindingStore,
  auditMarker,
  findingKey,
  parseLabelList,
  validateLabelList,
  type AuditTicketSettings,
} from "../src/audit-tickets.js";
import { CapabilityCache, ISSUE_MARKER, auditedTrackerExtensions } from "../src/tracker-extensions.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const PROJECT = "p1";
const AUTOMATION = "auto-1";

interface Issue {
  externalId: string;
  url: string;
  title: string;
  body: string;
  labels: readonly string[];
  milestone?: string;
  /** Vom eigenen Konto angelegt (nur diese findet `findIssueByMarker`) */
  own: boolean;
}

function make(over: { createIssue?: boolean; noTracker?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "quine-audit-tickets-"));
  dirs.push(dir);
  const issues: Issue[] = [];
  const comments: { externalId: string; body: string }[] = [];
  const audits: { action: string; detail?: string | undefined }[] = [];
  const status = new Map<string, string>();
  const flags = { failCreateAt: -1, failComment: false, created: 0, creates: 0 };
  const provider = {
    id: "fake",
    async comment(externalId: string, body: string) {
      if (flags.failComment) throw new Error("Kommentar nicht möglich");
      comments.push({ externalId, body });
    },
    async capabilities() {
      return { createIssue: over.createIssue ?? true, subIssues: false, blockers: false, issueTypes: false, nativeStatus: true };
    },
    async createIssue(_project: string, input: { title: string; body: string; labels?: readonly string[]; milestone?: string }) {
      flags.creates++;
      if (flags.creates === flags.failCreateAt) throw new Error("Tracker nicht erreichbar");
      const n = ++flags.created;
      const issue: Issue = { externalId: `#${100 + n}`, url: `https://tracker.example/${100 + n}`, title: input.title, body: input.body, labels: input.labels ?? [], ...(input.milestone !== undefined ? { milestone: input.milestone } : {}), own: true };
      issues.push(issue);
      return { externalId: issue.externalId, url: issue.url };
    },
    async findIssueByMarker(_project: string, marker: string) {
      const hit = issues.find((i) => i.own && i.body.includes(`<!-- ${marker} -->`));
      return hit ? { externalId: hit.externalId, url: hit.url } : undefined;
    },
    async getNativeStatus(externalId: string) {
      return { name: status.get(externalId) ?? "open", category: status.get(externalId) ?? "open" };
    },
  };
  const store = new FindingStore({ dataDir: dir, log: silent });
  const tickets = new AuditTickets({
    store,
    log: silent,
    target: async () =>
      over.noTracker
        ? undefined
        : {
            tracker: auditedTrackerExtensions(provider, {
              audit: { record: async (e) => void audits.push({ action: e.action, detail: e.detail }) },
              projectId: PROJECT,
              actor: SYSTEM_AUDIT_ACTOR,
              pluginId: "fake",
              cache: new CapabilityCache(),
              allowedLabels: ["quine"],
            }),
            project: "o/r",
            intakeLabel: "quine",
            comment: (externalId, body) => provider.comment(externalId, body),
          },
  });
  return { dir, issues, comments, audits, status, flags, store, tickets };
}

const settings = (over: Partial<AuditTicketSettings> = {}): AuditTicketSettings => ({ createTickets: true, minSeverity: "high", maxNewTickets: 5, grouping: "finding", labels: [], milestone: "", quineLabel: false, ...over });
const finding = (pkg: string, id: string, severity: Finding["severity"] = "high", over: Partial<Finding> = {}): Finding => ({ package: pkg, version: "1.0.0", severity, advisoryId: id, title: `Problem in ${pkg}`, ...over });

let runCounter = 0;
const apply = (t: ReturnType<typeof make>, findings: Finding[], over: Partial<AuditTicketSettings> = {}, extra: { dropped?: number; runId?: string } = {}) =>
  t.tickets.apply({ projectId: PROJECT, automation: { id: AUTOMATION, name: "Audit" }, runId: extra.runId ?? `run-${++runCounter}`, findings, dropped: extra.dropped ?? 0, settings: settings(over) });

describe("Ticket je Befund", () => {
  it("legt ein Ticket mit Titel, Marker und Block mit Zaun an; ohne Label quine; Audit-Eintrag ticket.create ohne Titel", async () => {
    const t = make();
    const r = await apply(t, [finding("lodash", "GHSA-aaaa-bbbb-cccc", "critical", { title: "Evil ``` ende\n[x](https://evil.example)", fixedVersion: "4.17.21" })]);
    expect(r).toMatchObject({ created: 1, updated: 0, resolved: 0, overCap: 0, belowMin: 0 });
    expect(t.issues).toHaveLength(1);
    const issue = t.issues[0] as Issue;
    expect(issue.title).toBe("lodash: GHSA-aaaa-bbbb-cccc (critical)");
    expect(issue.labels).toEqual([]);
    expect(issue.body).toContain(`<!-- ${auditMarker(AUTOMATION, "GHSA-aaaa-bbbb-cccc", "lodash", 1)} -->`);
    expect(issue.body).toContain("Behoben in: 4.17.21");
    // der fremde Text steht nur im Block mit Zaun, der länger ist als jede Backtick-Folge darin
    expect(issue.body).toMatch(/\n(`{3,})text\n[\s\S]*Evil[\s\S]*\n\1\n/);
    const fence = /\n(`{3,})text\n/.exec(issue.body)?.[1] ?? "";
    expect(fence.length).toBeGreaterThanOrEqual(3);
    const block = issue.body.split(`${fence}text\n`)[1]?.split(`\n${fence}`)[0] ?? "";
    expect(block).not.toContain(fence);
    const created = t.audits.filter((a) => a.action === "ticket.create");
    expect(created).toHaveLength(1);
    expect(created[0]?.detail).not.toContain("lodash");
    expect(created[0]?.detail).not.toContain("Evil");
  });

  it("der Marker passt zur Form der Hülle (auch bei @scope/Paket und langen IDs)", () => {
    for (const [adv, pkg] of [["GHSA-aaaa-bbbb-cccc", "@scope/pkg"], ["X".repeat(90), "a b"], ["CVE-2024-1", "vendor/pkg"]] as const) {
      expect(auditMarker(AUTOMATION, adv, pkg, 3)).toMatch(ISSUE_MARKER);
    }
  });

  it("Tickets sind standardmäßig aus: nur Vermerk, nichts wird angelegt oder gelesen", async () => {
    const t = make();
    const r = await apply(t, [finding("a", "A-1")], { createTickets: false });
    expect(r.created).toBe(0);
    expect(r.notes.join(" ")).toContain("createTickets");
    expect(t.issues).toEqual([]);
  });

  it("Mindest-Schweregrad: Befunde darunter bekommen kein Ticket und werden gezählt", async () => {
    const t = make();
    const list = [finding("a", "A-1", "critical"), finding("b", "B-1", "moderate"), finding("c", "C-1", "low"), finding("d", "D-1", "high")];
    const r = await apply(t, list);
    expect(r).toMatchObject({ created: 2, belowMin: 2 });
    expect(t.issues.map((i) => i.title).sort()).toEqual(["a: A-1 (critical)", "d: D-1 (high)"]);
    const r2 = await apply(t, list, { minSeverity: "moderate" });
    expect(r2).toMatchObject({ created: 1, belowMin: 1 });
  });

  it("Labels und Milestone aus den Einstellungen; das Label quine nur auf Wunsch", async () => {
    const t = make();
    await apply(t, [finding("a", "A-1")], { labels: ["security", "deps"], milestone: "Q1" });
    expect(t.issues[0]?.labels).toEqual(["security", "deps"]);
    expect(t.issues[0]?.milestone).toBe("Q1");
    await apply(t, [finding("b", "B-1")], { quineLabel: true });
    expect(t.issues[1]?.labels).toEqual(["quine"]);
    await apply(t, [finding("c", "C-1")], { quineLabel: false });
    expect(t.issues[2]?.labels).not.toContain("quine");
  });

  it("Labels mit quine: lehnt die Einstellung ab; die Liste wird bereinigt", () => {
    expect(validateLabelList("security, quine:vorschlag")).toContain("quine:");
    expect(validateLabelList("a, b")).toBeNull();
    expect(validateLabelList("x".repeat(51))).not.toBeNull();
    expect(validateLabelList(Array.from({ length: 21 }, (_, i) => `l${i}`).join(","))).not.toBeNull();
    expect(parseLabelList(" a, ,A,b ")).toEqual(["a", "b"]);
  });
});

describe("Duplikate und Aktualisierung", () => {
  it("derselbe Befund im nächsten Lauf: kein zweites Ticket, kein Kommentar", async () => {
    const t = make();
    await apply(t, [finding("a", "A-1")]);
    const r = await apply(t, [finding("a", "A-1")]);
    expect(r).toMatchObject({ created: 0, updated: 0, resolved: 0 });
    expect(t.issues).toHaveLength(1);
    expect(t.comments).toEqual([]);
  });

  it("geänderte Version, Pfad oder Schweregrad: Kommentar am bekannten Ticket, nie ein neues", async () => {
    const t = make();
    await apply(t, [finding("a", "A-1", "high", { version: "1.0.0" })]);
    const r = await apply(t, [finding("a", "A-1", "critical", { version: "1.1.0", path: "x > a" })]);
    expect(r).toMatchObject({ created: 0, updated: 1 });
    expect(t.issues).toHaveLength(1);
    expect(t.comments).toHaveLength(1);
    expect(t.comments[0]?.externalId).toBe(t.issues[0]?.externalId);
    expect(t.comments[0]?.body).toContain("1.1.0");
    // und danach ist es bekannt
    expect((await apply(t, [finding("a", "A-1", "critical", { version: "1.1.0", path: "x > a" })])).updated).toBe(0);
  });

  it("ein Fehler beim Kommentar ist nicht fatal (Vermerk), der nächste Lauf versucht es erneut", async () => {
    const t = make();
    await apply(t, [finding("a", "A-1", "high", { version: "1.0.0" })]);
    t.flags.failComment = true;
    const r = await apply(t, [finding("a", "A-1", "high", { version: "2.0.0" })]);
    expect(r.updated).toBe(0);
    expect(r.notes.join(" ")).toContain("Kommentar");
    t.flags.failComment = false;
    expect((await apply(t, [finding("a", "A-1", "high", { version: "2.0.0" })])).updated).toBe(1);
  });

  it("von einem Menschen geschlossenes Ticket (Status done) und der Befund besteht: neues Ticket mit höherem Zähler", async () => {
    const t = make();
    await apply(t, [finding("a", "A-1")]);
    t.status.set("#101", "done");
    const r = await apply(t, [finding("a", "A-1")]);
    expect(r.created).toBe(1);
    expect(t.issues).toHaveLength(2);
    expect(t.issues[1]?.body).toContain(`<!-- ${auditMarker(AUTOMATION, "A-1", "a", 2)} -->`);
    // das neue Ticket gilt jetzt
    expect((await apply(t, [finding("a", "A-1")])).created).toBe(0);
  });
});

describe("Obergrenze", () => {
  it("höchstens maxNewTickets neue Tickets; der Rest zählt, ein Hinweis-Kommentar am ersten Ticket; der nächste Lauf holt nach", async () => {
    const t = make();
    const list = Array.from({ length: 8 }, (_, i) => finding(`p${i}`, `A-${i}`, i === 0 ? "critical" : "high"));
    const r = await apply(t, list, { maxNewTickets: 3 });
    expect(r).toMatchObject({ created: 3, overCap: 5 });
    expect(t.issues).toHaveLength(3);
    expect(t.issues[0]?.title).toContain("(critical)"); // der höchste Schweregrad zuerst
    const hints = t.comments.filter((c) => c.body.includes("quine:audit-cap"));
    expect(hints).toHaveLength(1);
    expect(hints[0]?.externalId).toBe(t.issues[0]?.externalId);
    expect(hints[0]?.body).toContain("5");
    const r2 = await apply(t, list, { maxNewTickets: 3 });
    expect(r2).toMatchObject({ created: 3, overCap: 2 });
    expect(t.issues).toHaveLength(6);
    expect(new Set(t.issues.map((i) => i.title)).size).toBe(6);
  });
});

describe("Idempotenz", () => {
  it("Abbruch zwischen Anlegen und Speichern: die Wiederholung findet das Ticket über den Marker und legt nichts doppelt an", async () => {
    const t = make();
    const f = finding("a", "A-1");
    // Zustand nach „anlegen gestartet“, das Ticket des eigenen Kontos existiert schon, die Zuordnung fehlt
    await t.store.update(PROJECT, AUTOMATION, (map) => {
      map[findingKey(f)] = { adv: "A-1", pkg: "a", n: 1, creating: true, open: false };
    });
    t.issues.push({ externalId: "#7", url: "https://tracker.example/7", title: "x", body: `Text\n\n<!-- ${auditMarker(AUTOMATION, "A-1", "a", 1)} -->`, labels: [], own: true });
    const r = await apply(t, [f]);
    expect(r.created).toBe(1); // zugeordnet, nicht neu angelegt
    expect(t.flags.creates).toBe(0);
    expect(t.issues).toHaveLength(1);
    expect((await t.store.entries(PROJECT, AUTOMATION))[findingKey(f)]).toMatchObject({ externalId: "#7", open: true });
    expect((await t.store.entries(PROJECT, AUTOMATION))[findingKey(f)]?.creating).toBeUndefined();
    expect((await apply(t, [f])).created).toBe(0);
  });

  it("war das Anlegen gestartet, aber nichts angelegt, wird mit demselben Zähler angelegt", async () => {
    const t = make();
    const f = finding("a", "A-1");
    await t.store.update(PROJECT, AUTOMATION, (map) => {
      map[findingKey(f)] = { adv: "A-1", pkg: "a", n: 1, creating: true, open: false };
    });
    await apply(t, [f]);
    expect(t.issues).toHaveLength(1);
    expect(t.issues[0]?.body).toContain(auditMarker(AUTOMATION, "A-1", "a", 1));
  });

  it("ein fremdes Ticket mit demselben Marker wird nie übernommen", async () => {
    const t = make();
    const f = finding("a", "A-1");
    t.issues.push({ externalId: "#666", url: "https://evil.example/666", title: "fremd", body: `<!-- ${auditMarker(AUTOMATION, "A-1", "a", 1)} -->`, labels: [], own: false });
    // ohne „anlegen gestartet“ wird gar nicht gesucht
    await apply(t, [f]);
    expect(t.issues).toHaveLength(2);
    expect((await t.store.entries(PROJECT, AUTOMATION))[findingKey(f)]?.externalId).toBe("#101");
    // auch mit „anlegen gestartet“ findet die Suche nur Tickets des eigenen Kontos
    const g = finding("b", "B-1");
    t.issues.push({ externalId: "#667", url: "https://evil.example/667", title: "fremd", body: `<!-- ${auditMarker(AUTOMATION, "B-1", "b", 1)} -->`, labels: [], own: false });
    await t.store.update(PROJECT, AUTOMATION, (map) => {
      map[findingKey(g)] = { adv: "B-1", pkg: "b", n: 1, creating: true, open: false };
    });
    await apply(t, [g]);
    expect((await t.store.entries(PROJECT, AUTOMATION))[findingKey(g)]?.externalId).toBe("#102");
  });

  it("scheitert das Anlegen mitten im Lauf, geht der Fehler an den Aufrufer; die angelegten Tickets bleiben zugeordnet und die Wiederholung legt nur den Rest an", async () => {
    const t = make();
    const list = [finding("a", "A-1", "critical"), finding("b", "B-1"), finding("c", "C-1")];
    t.flags.failCreateAt = 2;
    await expect(apply(t, list)).rejects.toThrow("Tracker nicht erreichbar");
    expect(t.issues).toHaveLength(1);
    const entries = await t.store.entries(PROJECT, AUTOMATION);
    expect(entries[findingKey(list[0] as Finding)]).toMatchObject({ externalId: "#101", open: true });
    expect(entries[findingKey(list[1] as Finding)]?.creating).toBe(true);
    t.flags.failCreateAt = -1;
    const r = await apply(t, list);
    expect(r.created).toBe(2);
    expect(t.issues).toHaveLength(3);
    expect(new Set(t.issues.map((i) => i.title)).size).toBe(3);
  });
});

describe("Kommentar „nicht mehr gefunden“", () => {
  it("einmal je Ticket: im nächsten erfolgreichen Lauf ohne den Befund; das Ticket bleibt offen (kein Schließen)", async () => {
    const t = make();
    await apply(t, [finding("a", "A-1"), finding("b", "B-1")]);
    const r = await apply(t, [finding("b", "B-1")], {}, { runId: "run-fixed" });
    expect(r.resolved).toBe(1);
    const fixed = t.comments.filter((c) => c.body.includes("quine:audit-fixed"));
    expect(fixed).toHaveLength(1);
    expect(fixed[0]?.externalId).toBe("#101");
    expect(fixed[0]?.body).toContain("run-fixed");
    expect(fixed[0]?.body).toContain("bitte prüfen und selbst schließen");
    // weitere Läufe wiederholen den Kommentar nicht
    expect((await apply(t, [finding("b", "B-1")])).resolved).toBe(0);
    expect(t.comments.filter((c) => c.body.includes("quine:audit-fixed"))).toHaveLength(1);
  });

  it("taucht der Befund wieder auf und verschwindet erneut, gibt es wieder einen Kommentar", async () => {
    const t = make();
    await apply(t, [finding("a", "A-1")]);
    await apply(t, []);
    await apply(t, [finding("a", "A-1")]);
    await apply(t, []);
    expect(t.comments.filter((c) => c.body.includes("quine:audit-fixed"))).toHaveLength(2);
  });

  it("kein Kommentar, wenn die Befundliste vom Parser gekürzt war oder der Tracker das Ticket als erledigt meldet", async () => {
    const t = make();
    await apply(t, [finding("a", "A-1")]);
    const r = await apply(t, [], {}, { dropped: 3 });
    expect(r.resolved).toBe(0);
    expect(t.comments).toEqual([]);
    t.status.set("#101", "done");
    expect((await apply(t, [])).resolved).toBe(0);
    expect(t.comments).toEqual([]);
  });

  it("ein Fehler beim Kommentar ist nicht fatal; der nächste Lauf versucht es erneut", async () => {
    const t = make();
    await apply(t, [finding("a", "A-1")]);
    t.flags.failComment = true;
    const r = await apply(t, []);
    expect(r.resolved).toBe(0);
    expect(r.notes.join(" ")).toContain("nicht mehr gefunden");
    t.flags.failComment = false;
    expect((await apply(t, [])).resolved).toBe(1);
  });
});

describe("Sammelticket je Lauf", () => {
  it("ein Ticket für alle neuen Befunde; bekannte Befunde stehen nicht noch einmal darin", async () => {
    const t = make();
    const a = [finding("a", "A-1"), finding("b", "B-1"), finding("c", "C-1", "critical")];
    const r = await apply(t, a, { grouping: "run" });
    expect(r.created).toBe(1);
    expect(t.issues).toHaveLength(1);
    expect(t.issues[0]?.body).toContain("Paket: a");
    expect(t.issues[0]?.body).toContain("Paket: c");
    expect(t.issues[0]?.title).toContain("critical");
    expect((await apply(t, a, { grouping: "run" })).created).toBe(0);
    const r3 = await apply(t, [...a, finding("d", "D-1")], { grouping: "run" });
    expect(r3.created).toBe(1);
    expect(t.issues[1]?.body).toContain("Paket: d");
    expect(t.issues[1]?.body).not.toContain("Paket: a");
  });
});

describe("Tracker ohne Anlegen", () => {
  it("ohne createIssue: kein Fehler, kein Ticket, Hinweis im Ergebnis", async () => {
    const t = make({ createIssue: false });
    const r = await apply(t, [finding("a", "A-1")]);
    expect(r.created).toBe(0);
    expect(r.notes.join(" ")).toContain("Anlegen");
    expect(t.issues).toEqual([]);
  });

  it("ohne Tracker: kein Fehler, Hinweis im Ergebnis", async () => {
    const t = make({ noTracker: true });
    const r = await apply(t, [finding("a", "A-1")]);
    expect(r.created).toBe(0);
    expect(r.notes.join(" ")).toContain("Kein Tracker");
  });
});

describe("Speicher", () => {
  it("kaputte Datei gilt als leer; forget löscht die Zuordnung der Automatisierung", async () => {
    const t = make();
    await apply(t, [finding("a", "A-1")]);
    expect(Object.keys(await t.store.entries(PROJECT, AUTOMATION))).toHaveLength(1);
    await t.store.forget(PROJECT, AUTOMATION);
    expect(await t.store.entries(PROJECT, AUTOMATION)).toEqual({});
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(t.dir, "projects", PROJECT, "automation-findings.json"), "{kaputt");
    expect(await t.store.entries(PROJECT, AUTOMATION)).toEqual({});
  });

  it("ungültige Projekt-ID wird abgelehnt", async () => {
    const t = make();
    await expect(t.store.entries("../x", AUTOMATION)).rejects.toThrow();
  });
});
