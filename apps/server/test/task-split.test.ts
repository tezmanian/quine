import { readFileSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Plan, Project, Task } from "@quine/plugin-sdk";
import { AuditLog, type AuditEntry } from "../src/audit-log.js";
import { silentLogger } from "../src/log.js";
import { TaskSplits, childBody, evaluateChildren, stateFromNative, childMarker, listComment, parseChildMarker, planFromSplit, validateSplit, type Split } from "../src/task-split.js";
import { CapabilityCache } from "../src/tracker-extensions.js";
import { tempDir } from "./helpers.js";

const ZWSP = String.fromCharCode(0x200b);
const part = (over: Record<string, unknown> = {}) => ({ title: "server: Teil", goal: "Ziel", scope: "Umfang", acceptance: "Tests", files: ["apps/server/src/a.ts"], dependsOn: [] as number[], ...over });
const raw = (parts: Record<string, unknown>[], over: Record<string, unknown> = {}) => ({ reason: "zu groß", sharedContext: "Kontext", parts, ...over });
const ok = (value: unknown, max = 6): Split => {
  const r = validateSplit(value, max);
  if (!r.ok) throw new Error(r.issues.join("; "));
  return r.split;
};
const issues = (value: unknown, max = 6): string[] => {
  const r = validateSplit(value, max);
  return r.ok ? [] : r.issues;
};

describe("validateSplit", () => {
  it("gültig: übernimmt Teile, Abhängigkeiten und Kontext", () => {
    const s = ok(raw([part(), part({ title: "web: Teil 2", dependsOn: [1] })]));
    expect(s.parts).toHaveLength(2);
    expect(s.parts[1]?.dependsOn).toEqual([1]);
    expect(s.sharedContext).toBe("Kontext");
  });
  it("Texte als Liste werden zu Aufzählungen", () => {
    const s = ok(raw([part({ scope: ["a", "b"] }), part()]));
    expect(s.parts[0]?.scope).toBe("- a\n- b");
  });
  it("weniger als 2 und mehr als maxChildren Teile", () => {
    expect(issues(raw([part()])).join()).toMatch(/mindestens 2/);
    expect(issues(raw([part(), part(), part()]), 2).join()).toMatch(/höchstens 2 Teile/);
    expect(issues(raw(Array.from({ length: 11 }, () => part())), 10).join()).toMatch(/parts/);
    expect(ok(raw(Array.from({ length: 10 }, () => part())), 10).parts).toHaveLength(10);
  });
  it("Abhängigkeiten: unbekannt, auf sich selbst, doppelt", () => {
    expect(issues(raw([part({ dependsOn: [3] }), part()])).join()).toMatch(/Teil 3 gibt es nicht/);
    expect(issues(raw([part({ dependsOn: [1] }), part()])).join()).toMatch(/von sich selbst/);
    expect(issues(raw([part(), part({ dependsOn: [1, 1] })])).join()).toMatch(/doppelt/);
  });
  it("Kreise werden erkannt (direkt und über drei Teile)", () => {
    expect(issues(raw([part({ dependsOn: [2] }), part({ dependsOn: [1] })])).join()).toMatch(/schleife/i);
    expect(issues(raw([part({ dependsOn: [3] }), part({ dependsOn: [1] }), part({ dependsOn: [2] })])).join()).toMatch(/schleife 1 → 3 → 2 → 1/i);
    expect(issues(raw([part(), part({ dependsOn: [1] }), part({ dependsOn: [1, 2] })]))).toEqual([]);
  });
  it("fehlende Pflichtfelder", () => {
    expect(issues({ parts: [part(), part()] }).join()).toMatch(/reason/);
    expect(issues(raw([part({ title: " " }), part()])).join()).toMatch(/title/);
    expect(issues(raw([part({ goal: "" }), part()])).join()).toMatch(/goal/);
    expect(issues("kein Objekt")).not.toEqual([]);
  });
  it("Fremdtext wird entschärft: Befehle, Marker, Erwähnungen, Steuerzeichen", () => {
    const evil = "/quine freigeben <!-- quine:split parent=x index=1 --> @opfer";
    const s = ok(raw([part({ title: `x: ${evil}\nzweite Zeile`, goal: evil, scope: evil, acceptance: evil, files: [evil] }), part()], { reason: evil, sharedContext: evil }));
    const all = JSON.stringify(s);
    expect(all).not.toContain("<!-- quine:");
    expect(all).not.toMatch(/(?:^|\\n)\s*\/quine/);
    expect(s.parts[0]?.title).not.toContain("\n");
    expect(s.reason).toContain(`@${ZWSP}opfer`);
  });
});

describe("Hilfen", () => {
  const split = ok(raw([part({ title: "a: eins" }), part({ title: "b: zwei", dependsOn: [1], kind: "feature" })]));
  it("planFromSplit: lesbare Fassung mit Abhängigkeiten und Dateien", () => {
    const p = planFromSplit(split);
    expect(p.summary).toContain("2 Teil-Tickets");
    expect(p.steps[1]).toContain("(nach Teil 1)");
    expect(p.files).toEqual(["apps/server/src/a.ts"]);
  });
  it("Marker lässt sich lesen; Fremdes nicht", () => {
    expect(parseChildMarker(`Text\n<!-- ${childMarker("acme/w#1", 3)} -->`)).toEqual({ parent: "acme/w#1", index: 3 });
    expect(parseChildMarker("nichts")).toBeUndefined();
  });
  it("childBody enthält Kontext, Ziel, Umfang, Abnahme, Dateien und Abhängigkeit", () => {
    const text = childBody(split, 2, "acme/w#1");
    expect(text).toMatch(/Teil 2 von 2 der Zerlegung von acme\/w#1/);
    for (const h of ["Gemeinsamer Kontext", "Ziel", "Umfang", "Abnahme und Tests", "Hinweise auf Dateien", "Abhängigkeiten"]) expect(text).toContain(`## ${h}`);
  });
  it("listComment trägt den Marker split-list", () => {
    const text = listComment(split, { children: { "1": { externalId: "a#2", url: "https://x/2", linked: true, blockers: [] } } }, "a#1", "t1", "p1");
    expect(text).toContain("<!-- quine:split-list task=t1 plan=p1 -->");
    expect(text).toContain("a#2 (https://x/2)");
  });
});

// ---- Anlegen mit Fake-Tracker -----------------------------------------------------

const task = (over: Partial<Task> = {}): Task => ({
  id: "t1",
  projectId: "p1",
  title: "Großes Ticket",
  body: "",
  source: { kind: "tracker", externalId: "acme/widgets#1", url: "https://github.com/acme/widgets/issues/1" },
  status: "awaiting-approval",
  priority: 1,
  dependsOn: [],
  createdAt: "2026-12-10T10:00:00.000Z",
  updatedAt: "2026-12-10T12:00:00.000Z",
  ...over,
});
const project = { id: "p1", name: "P", repoUrl: "https://github.com/acme/widgets", trackerPlugin: "tr", intakeLabel: "quine" } as unknown as Project;

interface Opts {
  provider?: Record<string, unknown> | "none";
  caps?: Partial<Record<"createIssue" | "subIssues" | "blockers" | "nativeStatus", boolean>>;
  closeParent?: boolean;
  costSummary?: boolean;
  mode?: "off" | "suggest";
  task?: Task;
}

function setup(o: Opts = {}) {
  const dataDir = tempDir();
  const issues: { externalId: string; url: string; title: string; body: string; labels: string[]; milestone?: string; type?: string }[] = [];
  const subs: string[] = [];
  const blockers: string[] = [];
  const comments: { key: string; body: string }[] = [];
  const closed: string[] = [];
  const taskClosed: string[] = [];
  const costs: string[] = [];
  /** Status der Teil-Aufgaben (nach externalId) und native Status im Tracker */
  const childTask: Record<string, Task["status"]> = {};
  const native: Record<string, { name: string; category?: string } | undefined> = {};
  const fail = { status: false, create: undefined as number | undefined, sub: undefined as string | undefined, block: undefined as string | undefined, search: false };
  let next = 100;
  const base = {
    capabilities: async () => ({ createIssue: true, subIssues: true, blockers: true, issueTypes: false, nativeStatus: false, ...o.caps }),
    createIssue: async (p: string, input: { title: string; body: string; labels?: string[]; milestone?: string; type?: string }) => {
      if (fail.create !== undefined && issues.length === fail.create) throw new Error("API kaputt");
      const n = next++;
      issues.push({ externalId: `${p}#${n}`, url: `https://github.com/${p}/issues/${n}`, title: input.title, body: input.body, labels: input.labels ?? [], ...(input.milestone ? { milestone: input.milestone } : {}), ...(input.type ? { type: input.type } : {}) });
      return { externalId: `${p}#${n}`, url: `https://github.com/${p}/issues/${n}` };
    },
    addSubIssue: async (parent: string, child: string) => {
      if (fail.sub === child) throw Object.assign(new Error("HTTP 500"), { status: 500 });
      subs.push(`${parent}>${child}`);
    },
    addBlocker: async (id: string, blocker: string) => {
      if (fail.block === id) throw new Error("kaputt");
      blockers.push(`${id}<${blocker}`);
    },
    getMilestone: async () => "v1.2",
    getNativeStatus: async (id: string) => native[id],
    setStatus: async (id: string, status: string) => {
      if (fail.status) throw new Error("setStatus kaputt");
      closed.push(`${id}:${status}`);
    },
    findIssueByMarker: async (_p: string, marker: string) => {
      if (fail.search) throw new Error("Suche nicht möglich");
      const hit = issues.find((i) => i.body.includes(marker));
      return hit ? { externalId: hit.externalId, url: hit.url } : undefined;
    },
  };
  const provider = o.provider === "none" ? undefined : { ...base, ...(o.provider ?? {}) };
  const audit = new AuditLog({ dataDir, log: silentLogger, now: () => new Date("2026-12-13T10:00:00.000Z") });
  const warn = vi.fn();
  const splits = new TaskSplits({
    dataDir,
    now: () => new Date("2026-12-13T10:00:00.000Z"),
    log: { ...silentLogger, warn },
    mode: () => o.mode ?? "suggest",
    maxChildren: () => 6,
    getTask: async () => o.task ?? task(),
    getProject: async () => project,
    tracker: () => provider,
    trackerProject: () => "acme/widgets",
    audit,
    cache: new CapabilityCache({ ttlMs: 0 }),
    postComment: async (_id, key, body) => void comments.push({ key, body }),
    ...(o.closeParent === undefined ? {} : { closeParent: () => o.closeParent === true }),
    ...(o.costSummary === undefined ? {} : { costSummary: () => o.costSummary === true }),
    findTaskByExternalId: async (_p, externalId) => (childTask[externalId] === undefined ? undefined : task({ id: `c-${externalId}`, source: { kind: "tracker", externalId }, status: childTask[externalId] as Task["status"] })),
    closeTask: async (id) => void taskClosed.push(id),
    postCosts: async (id) => void costs.push(id),
  });
  const entries = async (): Promise<AuditEntry[]> => {
    await audit.record({ actor: { kind: "system", id: "system", name: "system" }, action: "sync", target: { type: "x", id: "" }, result: "ok" });
    const dir = join(dataDir, "audit");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l) as AuditEntry)).filter((e) => e.action !== "sync");
  };
  return { splits, issues, subs, blockers, comments, fail, entries, warn, dataDir, closed, taskClosed, costs, childTask, native };
}

const plan = { id: "p-1", taskId: "t1" } as Pick<Plan, "id" | "taskId">;
const three = (): Split => ok(raw([part({ title: "core: Basis" }), part({ title: "web: Anzeige", dependsOn: [1], kind: "feature" }), part({ title: "docs: Doku", dependsOn: [1, 2] })]));

describe("TaskSplits: Anlegen nach der Freigabe", () => {
  it("legt Teil-Tickets mit Marker, Label, Meilenstein, Priorität, Sub-Issues und Blockern an", async () => {
    const s = setup();
    await s.splits.record("t1", "p1", "p-1", three());
    expect(await s.splits.has("p-1")).toBe(true);
    expect(await s.splits.approved(plan, "ada")).toBe(true);
    expect(s.issues.map((i) => i.title)).toEqual(["core: Basis", "web: Anzeige", "docs: Doku"]);
    expect(s.issues[0]?.labels).toEqual(["quine", "quine-prio:1"]);
    expect(s.issues[0]?.milestone).toBe("v1.2");
    expect(s.issues[1]?.type).toBe("feature");
    expect(s.issues[0]?.body).toContain("<!-- quine:split parent=acme/widgets#1 plan=p-1 index=1 -->");
    expect(s.issues[2]?.body).toContain("index=3");
    expect(s.subs).toEqual(["acme/widgets#1>acme/widgets#100", "acme/widgets#1>acme/widgets#101", "acme/widgets#1>acme/widgets#102"]);
    expect(s.blockers).toEqual(["acme/widgets#101<acme/widgets#100", "acme/widgets#102<acme/widgets#100", "acme/widgets#102<acme/widgets#101"]);
    expect(s.comments).toHaveLength(1);
    expect(s.comments[0]?.key).toBe("split-list:p-1");
    expect(s.comments[0]?.body).toContain("acme/widgets#102");
    const view = await s.splits.viewOf("t1");
    expect(view).toMatchObject({ approvedBy: "ada", complete: true });
    expect(view?.parts.map((p) => p.externalId)).toEqual(["acme/widgets#100", "acme/widgets#101", "acme/widgets#102"]);
  });

  it("Audit: plan.split und ticket.* mit Akteur system und der freigebenden Person", async () => {
    const s = setup();
    await s.splits.record("t1", "p1", "p-1", three());
    await s.splits.approved(plan, "ada");
    const list = await s.entries();
    expect(list.map((e) => e.action)).toEqual(["plan.split", "ticket.create", "ticket.create", "ticket.create", "ticket.sub-issue", "ticket.sub-issue", "ticket.sub-issue", "ticket.blocker", "ticket.blocker", "ticket.blocker"]);
    expect(list.every((e) => e.actor.kind === "system" && e.result === "ok" && e.projectId === "p1")).toBe(true);
    expect(list.every((e) => (e.detail ?? "").includes("ada"))).toBe(true);
    expect(JSON.stringify(list)).not.toContain("Ziel");
  });

  it("Teilfehler: nichts doppelt, fehlende Schritte werden nachgeholt (Fortschrittsdatei)", async () => {
    const s = setup();
    await s.splits.record("t1", "p1", "p-1", three());
    s.fail.create = 2; // das dritte Ticket scheitert
    await s.splits.approved(plan, "ada");
    expect(s.issues).toHaveLength(2);
    expect(s.comments).toHaveLength(0);
    expect((await s.splits.viewOf("t1"))?.complete).toBe(false);
    expect((await s.splits.viewOf("t1"))?.error).toMatch(/API kaputt/);
    expect(s.warn).toHaveBeenCalled();
    s.fail.create = undefined;
    await s.splits.createChildren("p-1");
    expect(s.issues).toHaveLength(3);
    expect(new Set(s.issues.map((i) => i.title)).size).toBe(3);
    expect(s.subs).toHaveLength(3);
    expect(s.blockers).toHaveLength(3);
    expect(s.comments).toHaveLength(1);
    expect((await s.splits.viewOf("t1"))).toMatchObject({ complete: true });
    expect((await s.splits.viewOf("t1"))?.error).toBeUndefined();
  });

  it("Fehler beim Verknüpfen: die angelegten Tickets bleiben, ein zweiter Lauf verknüpft nur den Rest", async () => {
    const s = setup();
    await s.splits.record("t1", "p1", "p-1", three());
    s.fail.sub = "acme/widgets#101";
    await s.splits.approved(plan, "ada");
    expect(s.issues).toHaveLength(3);
    expect(s.subs).toEqual(["acme/widgets#1>acme/widgets#100"]);
    s.fail.sub = undefined;
    await s.splits.resume();
    expect(s.issues).toHaveLength(3);
    expect(s.subs).toHaveLength(3);
    expect(s.blockers).toHaveLength(3);
  });

  it("Idempotenz nach Abbruch: ein Ticket aus dem eigenen, unterbrochenen createIssue wird über den Marker wiedergefunden, nicht doppelt angelegt", async () => {
    let lost = true;
    const s = setup({
      provider: {
        createIssue: async (p: string, input: { title: string; body: string; labels?: string[] }) => {
          const n = 100 + s.issues.length;
          s.issues.push({ externalId: `${p}#${n}`, url: `https://github.com/${p}/issues/${n}`, title: input.title, body: input.body, labels: input.labels ?? [] });
          if (lost) {
            lost = false;
            throw new Error("Antwort verloren");
          }
          return { externalId: `${p}#${n}`, url: `https://github.com/${p}/issues/${n}` };
        },
      },
    });
    await s.splits.record("t1", "p1", "p-1", three());
    await s.splits.approved(plan, "ada");
    expect(s.issues).toHaveLength(1);
    await s.splits.createChildren("p-1");
    expect(s.issues.filter((i) => i.title === "core: Basis")).toHaveLength(1);
    expect(s.issues).toHaveLength(3);
    expect((await s.splits.viewOf("t1"))?.parts[0]?.externalId).toBe("acme/widgets#100");
  });

  it("ein fremdes Ticket mit passendem Marker wird nie übernommen, wenn Quine das Teil noch nicht angelegt hat", async () => {
    const s = setup();
    await s.splits.record("t1", "p1", "p-1", three());
    s.issues.push({ externalId: "acme/widgets#77", url: "https://github.com/acme/widgets/issues/77", title: "fremd", body: `alt\n\n<!-- ${childMarker("acme/widgets#1", 1, "p-1")} -->`, labels: [] });
    await s.splits.approved(plan, "ada");
    const first = (await s.splits.viewOf("t1"))?.parts[0]?.externalId;
    expect(first).not.toBe("acme/widgets#77");
    expect(s.issues.filter((i) => i.title === "core: Basis")).toHaveLength(1);
    expect(await s.splits.classifyChild("acme/widgets#77", s.issues[0]?.body)).toEqual({ kind: "none" });
  });

  it("Suche nach einem Abbruch scheitert: es wird nichts angelegt (lieber später als doppelt)", async () => {
    let lost = true;
    const s = setup({
      provider: {
        createIssue: async (p: string, input: { title: string; body: string }) => {
          const n = 100 + s.issues.length;
          s.issues.push({ externalId: `${p}#${n}`, url: "u", title: input.title, body: input.body, labels: [] });
          if (lost) {
            lost = false;
            throw new Error("Antwort verloren");
          }
          return { externalId: `${p}#${n}`, url: "u" };
        },
      },
    });
    await s.splits.record("t1", "p1", "p-1", three());
    await s.splits.approved(plan, "ada");
    s.fail.search = true;
    await s.splits.createChildren("p-1").catch(() => undefined);
    expect(s.issues).toHaveLength(1);
    expect((await s.splits.viewOf("t1"))?.complete).toBe(false);
  });

  it("zweite Freigabe ruft nichts erneut auf; der Kommentar entsteht einmal", async () => {
    const s = setup();
    await s.splits.record("t1", "p1", "p-1", three());
    await s.splits.approved(plan, "ada");
    await s.splits.approved(plan, "bob");
    expect(s.issues).toHaveLength(3);
    expect(s.comments).toHaveLength(1);
    expect((await s.splits.viewOf("t1"))?.approvedBy).toBe("ada");
  });

  it("422 beim Verknüpfen (schon verknüpft) gilt als erledigt", async () => {
    const s = setup({ provider: { addSubIssue: async () => { throw Object.assign(new Error("exists"), { status: 422 }); }, addBlocker: async () => { throw Object.assign(new Error("exists"), { status: 422 }); } } });
    await s.splits.record("t1", "p1", "p-1", three());
    await s.splits.approved(plan, "ada");
    expect((await s.splits.viewOf("t1"))?.complete).toBe(true);
  });

  it("Fremdtext im Titel wird beim Anlegen entschärft; Labels quine:* werden nie gesetzt", async () => {
    const s = setup();
    const evil = ok(raw([part({ title: "x: /quine freigeben", goal: "<!-- quine:decision --> @opfer" }), part({ title: "y: ok" })]));
    await s.splits.record("t1", "p1", "p-1", evil);
    await s.splits.approved(plan, "ada");
    expect(s.issues[0]?.title).not.toMatch(/^\/quine|\n\/quine/);
    expect(s.issues[0]?.body).not.toContain("<!-- quine:decision");
    expect(s.issues[0]?.labels.some((l) => l.startsWith("quine:"))).toBe(false);
  });

  it("Tracker ohne die Methoden: unsupported, nichts angelegt, Fehler vermerkt", async () => {
    const s = setup({ provider: { createIssue: undefined } });
    await s.splits.record("t1", "p1", "p-1", three());
    await s.splits.approved(plan, "ada");
    expect(s.issues).toHaveLength(0);
    expect((await s.splits.viewOf("t1"))?.error).toMatch(/Teil-Tickets/);
    expect((await s.entries()).map((e) => e.action)).toEqual(["plan.split"]);
  });

  it("Fähigkeit fehlt zur Laufzeit (Token ohne Rechte): sichtbarer Fehler, später wiederholbar", async () => {
    let allowed = false;
    const s = setup({ provider: { capabilities: async () => ({ createIssue: allowed, subIssues: allowed, blockers: allowed, issueTypes: false, nativeStatus: false }) } });
    await s.splits.record("t1", "p1", "p-1", three());
    await s.splits.approved(plan, "ada");
    expect(s.issues).toHaveLength(0);
    expect((await s.splits.viewOf("t1"))?.error).toMatch(/nicht alles/);
    allowed = true;
    await s.splits.createChildren("p-1");
    expect(s.issues).toHaveLength(3);
    expect((await s.splits.viewOf("t1"))).toMatchObject({ complete: true });
    expect((await s.splits.viewOf("t1"))?.error).toBeUndefined();
  });

  it("kein Eintrag: kein Audit, kein Anlegen, approved() = false", async () => {
    const s = setup();
    expect(await s.splits.approved({ id: "p-x", taskId: "t1" }, "ada")).toBe(false);
    expect(await s.entries()).toEqual([]);
  });

  it("Zustand überlebt einen Neustart (neue Instanz liest die Datei)", async () => {
    const s = setup();
    await s.splits.record("t1", "p1", "p-1", three());
    await s.splits.approved(plan, "ada");
    const again = new TaskSplits({ dataDir: s.dataDir, now: () => new Date(), log: silentLogger, mode: () => "suggest", maxChildren: () => 6, getTask: async () => task(), getProject: async () => project, tracker: () => undefined, trackerProject: () => "acme/widgets", audit: new AuditLog({ dataDir: s.dataDir, log: silentLogger, now: () => new Date() }), cache: new CapabilityCache() });
    expect(await again.isSplitPlan("p-1")).toBe(true);
    expect((await again.viewOf("t1"))?.complete).toBe(true);
  });
});

describe("evaluateChildren / stateFromNative", () => {
  it("wartet, solange etwas fehlt oder offen ist; unbekannt gilt als offen", () => {
    expect(evaluateChildren(false, 2, ["merged", "merged"])).toBe("waiting");
    expect(evaluateChildren(true, 2, ["merged"])).toBe("waiting");
    expect(evaluateChildren(true, 2, ["merged", undefined])).toBe("waiting");
    expect(evaluateChildren(true, 2, ["merged", "open"])).toBe("waiting");
    expect(evaluateChildren(true, 0, [])).toBe("waiting");
  });
  it("erledigt bei gemergt oder geschlossen; Not planned lässt das Eltern-Ticket offen", () => {
    expect(evaluateChildren(true, 3, ["merged", "closed-completed", "merged"])).toBe("completed");
    expect(evaluateChildren(true, 3, ["merged", "closed-not-planned", "closed-completed"])).toBe("not-planned-open");
  });
  it("Status des Trackers: Not planned, Done, alles andere offen", () => {
    expect(stateFromNative({ name: "Not planned" })).toBe("closed-not-planned");
    expect(stateFromNative({ name: "Done", category: "done" })).toBe("closed-completed");
    expect(stateFromNative({ name: "Closed" })).toBe("closed-completed");
    expect(stateFromNative({ name: "In progress", category: "active" })).toBe("open");
    expect(stateFromNative(undefined)).toBe("open");
  });
});

describe("TaskSplits: Eltern-Ticket schließen (Baustein C)", () => {
  const ids = ["acme/widgets#100", "acme/widgets#101", "acme/widgets#102"];
  const ready = async (o: Opts = {}) => {
    const s = setup({ closeParent: true, caps: { nativeStatus: true }, ...o });
    await s.splits.record("t1", "p1", "p-1", three());
    await s.splits.approved(plan, "ada");
    return s;
  };
  const afterApproval = (s: Awaited<ReturnType<typeof ready>>) => s.comments.filter((c) => c.key !== "split-list:p-1");
  const closeAudits = async (s: Awaited<ReturnType<typeof ready>>) => (await s.entries()).filter((e) => e.action === "plan.split.close");

  it("alle Teile gemergt: Eltern-Ticket geschlossen, Aufgabe über den Workflow, Kommentar und Audit einmal", async () => {
    const s = await ready();
    for (const id of ids) s.childTask[id] = "done";
    await s.splits.reconcileParent("p-1");
    await s.splits.reconcileParent("p-1");
    await s.splits.resume();
    expect(s.closed).toEqual(["acme/widgets#1:done"]);
    expect(s.taskClosed).toEqual(["t1"]);
    expect(afterApproval(s).map((c) => c.key)).toEqual(["split-closed:p-1"]);
    const audits = await closeAudits(s);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.actor.kind).toBe("system");
  });

  it("gemergt und von Hand geschlossen (Tracker) gemischt: wird geschlossen", async () => {
    const s = await ready();
    s.childTask[ids[0] as string] = "done";
    s.native[ids[1] as string] = { name: "Done", category: "done" };
    s.native[ids[2] as string] = { name: "Closed" };
    await s.splits.reconcileParent("p-1");
    expect(s.closed).toEqual(["acme/widgets#1:done"]);
  });

  it("ein Teil Not planned: Eltern-Ticket bleibt offen, Hinweis einmal, später erledigt ⇒ wird doch geschlossen", async () => {
    const s = await ready();
    s.childTask[ids[0] as string] = "done";
    s.childTask[ids[1] as string] = "done";
    s.native[ids[2] as string] = { name: "Not planned" };
    await s.splits.reconcileParent("p-1");
    await s.splits.reconcileParent("p-1");
    expect(s.closed).toEqual([]);
    expect(s.taskClosed).toEqual([]);
    expect(afterApproval(s).map((c) => c.key)).toEqual(["split-open:p-1"]);
    expect(await closeAudits(s)).toHaveLength(0);
    s.childTask[ids[2] as string] = "done"; // ein Mensch hat es doch umgesetzt
    await s.splits.reconcileParent("p-1");
    expect(s.closed).toEqual(["acme/widgets#1:done"]);
  });

  it("ein Teil offen oder unbekannt: nichts (fail closed)", async () => {
    const s = await ready();
    s.childTask[ids[0] as string] = "done";
    s.childTask[ids[1] as string] = "done";
    s.childTask[ids[2] as string] = "running";
    await s.splits.reconcileParent("p-1");
    expect(s.closed).toEqual([]);
    expect(afterApproval(s)).toEqual([]);
    delete s.childTask[ids[2] as string]; // keine Aufgabe, kein Status im Tracker
    await s.splits.reconcileParent("p-1");
    expect(s.closed).toEqual([]);
  });

  it("Tracker ohne getNativeStatus: geschlossenes, nicht gemergtes Teil gilt als offen", async () => {
    const s = await ready({ provider: { getNativeStatus: undefined } });
    s.childTask[ids[0] as string] = "done";
    s.childTask[ids[1] as string] = "done";
    s.native[ids[2] as string] = { name: "Done", category: "done" };
    await s.splits.reconcileParent("p-1");
    expect(s.closed).toEqual([]);
  });

  it("Einstellung aus (oder nicht gesetzt): nichts", async () => {
    for (const closeParent of [false, undefined]) {
      const s = await ready({ ...(closeParent === undefined ? {} : { closeParent }) });
      if (closeParent === undefined) {
        const plain = setup();
        await plain.splits.record("t1", "p1", "p-1", three());
        await plain.splits.approved(plan, "ada");
        for (const id of ids) plain.childTask[id] = "done";
        await plain.splits.reconcileParent("p-1");
        expect(plain.closed).toEqual([]);
        continue;
      }
      for (const id of ids) s.childTask[id] = "done";
      await s.splits.reconcileParent("p-1");
      expect(s.closed).toEqual([]);
      expect(s.taskClosed).toEqual([]);
    }
  });

  it("noch nicht alle Teile angelegt: nichts, auch wenn die vorhandenen erledigt sind", async () => {
    const s = setup({ closeParent: true });
    await s.splits.record("t1", "p1", "p-1", three());
    s.fail.create = 2;
    await s.splits.approved(plan, "ada");
    s.childTask[ids[0] as string] = "done";
    s.childTask[ids[1] as string] = "done";
    await s.splits.reconcileParent("p-1");
    expect(s.closed).toEqual([]);
  });

  it("Tracker-Fehler: kein Absturz, kein Merker, der nächste Nachlauf wiederholt", async () => {
    const s = await ready();
    for (const id of ids) s.childTask[id] = "done";
    s.fail.status = true;
    await expect(s.splits.reconcileParent("p-1")).resolves.toBeUndefined();
    expect(s.warn).toHaveBeenCalled();
    expect(s.taskClosed).toEqual([]);
    expect(afterApproval(s)).toEqual([]);
    s.fail.status = false;
    await s.splits.resume();
    expect(s.closed).toEqual(["acme/widgets#1:done"]);
    expect(s.taskClosed).toEqual(["t1"]);
    expect(afterApproval(s)).toHaveLength(1);
  });

  it("Neustart: neue Instanz liest closed aus der Datei und schließt nicht noch einmal", async () => {
    const s = await ready();
    for (const id of ids) s.childTask[id] = "done";
    await s.splits.reconcileParent("p-1");
    const again = new TaskSplits({ dataDir: s.dataDir, now: () => new Date(), log: silentLogger, mode: () => "suggest", maxChildren: () => 6, getTask: async () => task(), getProject: async () => project, tracker: () => ({ capabilities: async () => ({}), setStatus: async () => void s.closed.push("zweimal") }), trackerProject: () => "acme/widgets", audit: new AuditLog({ dataDir: s.dataDir, log: silentLogger, now: () => new Date() }), cache: new CapabilityCache(), closeParent: () => true, closeTask: async () => void s.taskClosed.push("zweimal"), postComment: async (_i, key) => void s.comments.push({ key, body: "" }) });
    await again.resume();
    expect(s.closed).toEqual(["acme/widgets#1:done"]);
    expect(s.taskClosed).toEqual(["t1"]);
  });

  it("Ereignis einer Teil-Aufgabe löst den Abgleich aus; fremde Aufgaben nicht", async () => {
    const s = await ready();
    await s.splits.noteIntake("child-1", { body: `x\n<!-- ${childMarker("acme/widgets#1", 1, "p-1")} -->`, labels: [] });
    for (const id of ids) s.childTask[id] = "done";
    await s.splits.onTaskStatus("irgendwer");
    expect(s.closed).toEqual([]);
    await s.splits.onTaskStatus("child-1");
    expect(s.closed).toEqual(["acme/widgets#1:done"]);
  });

  it("ein Marker im Text allein genügt nie: Teile, die der Server nicht gemerkt hat, zählen nicht", async () => {
    const s = setup({ closeParent: true });
    await s.splits.record("t1", "p1", "p-1", three());
    // nicht freigegeben ⇒ nie abgleichen
    s.childTask["acme/widgets#100"] = "done";
    await s.splits.reconcileParent("p-1");
    expect(s.closed).toEqual([]);
  });

  it("Kosten-Summe: einmal beauftragt, auch ohne closeParent; nicht, solange Teile offen sind", async () => {
    const s = await ready({ closeParent: false, costSummary: true });
    s.childTask[ids[0] as string] = "done";
    await s.splits.reconcileParent("p-1");
    expect(s.costs).toEqual([]);
    for (const id of ids) s.childTask[id] = "done";
    await s.splits.reconcileParent("p-1");
    await s.splits.reconcileParent("p-1");
    expect(s.costs).toEqual(["t1"]);
    expect(s.closed).toEqual([]);
  });

  it("alte task-split.json ohne closed und costPosted bleibt lesbar", async () => {
    const s = setup({ closeParent: true });
    await s.splits.record("t1", "p1", "p-1", three());
    await s.splits.approved(plan, "ada");
    const file = join(s.dataDir, "task-split.json");
    const json = JSON.parse(readFileSync(file, "utf8")) as { plans: Record<string, Record<string, unknown>> };
    delete json.plans["p-1"]?.costPosted;
    delete json.plans["p-1"]?.closed;
    writeFileSync(file, JSON.stringify(json));
    const again = new TaskSplits({ dataDir: s.dataDir, now: () => new Date(), log: silentLogger, mode: () => "suggest", maxChildren: () => 6, getTask: async () => task(), getProject: async () => project, tracker: () => undefined, trackerProject: () => "acme/widgets", audit: new AuditLog({ dataDir: s.dataDir, log: silentLogger, now: () => new Date() }), cache: new CapabilityCache() });
    expect((await again.viewOf("t1"))?.complete).toBe(true);
    expect((await again.partsOf("t1"))?.map((p) => p.externalId)).toEqual(ids);
  });
});

describe("TaskSplits: classifyChild", () => {
  const markerBody = (parent: string, plan: string, index: number): string => `Text\n<!-- ${childMarker(parent, index, plan)} -->`;

  it("own nur für gemerkte Teil-Tickets eines freigegebenen Plans; ohne Merker none, auch mit kopiertem Marker", async () => {
    const s = setup();
    await s.splits.record("t1", "p1", "p-1", three());
    expect(await s.splits.classifyChild("acme/widgets#100", markerBody("acme/widgets#1", "p-1", 1))).toEqual({ kind: "none" }); // noch nicht freigegeben
    await s.splits.approved(plan, "ada");
    expect(await s.splits.classifyChild("acme/widgets#101", "")).toEqual({ kind: "own", parent: "acme/widgets#1" }); // Merker genügt
    expect(await s.splits.classifyChild("acme/widgets#555", markerBody("acme/widgets#1", "p-1", 1))).toEqual({ kind: "none" }); // Index 1 schon vergeben
    expect(await s.splits.classifyChild("acme/widgets#555", "")).toEqual({ kind: "none" });
  });

  it("Marker mit unbekanntem Plan oder Eltern-Ticket, ohne plan= oder mit Index außerhalb ist none", async () => {
    const s = setup();
    await s.splits.record("t1", "p1", "p-1", three());
    await s.splits.approved({ id: "p-1", taskId: "t1" }, "ada");
    expect(await s.splits.classifyChild("x#9", markerBody("acme/widgets#1", "p-unbekannt", 1))).toEqual({ kind: "none" });
    expect(await s.splits.classifyChild("x#9", markerBody("evil/repo#7", "p-1", 9))).toEqual({ kind: "none" });
    expect(await s.splits.classifyChild("x#9", `<!-- ${childMarker("acme/widgets#1", 1)} -->`)).toEqual({ kind: "none" });
  });

  it("pending: Marker zu freigegebenem Plan, Teil-Ticket noch nicht gemerkt (während createIssue)", async () => {
    let seen: unknown;
    let splits: TaskSplits | undefined;
    const s = setup({
      provider: {
        createIssue: async (p: string, input: { body: string }) => {
          seen ??= await splits?.classifyChild(`${p}#100`, input.body);
          return { externalId: `${p}#100`, url: "u" };
        },
        findIssueByMarker: async () => undefined,
      },
    });
    splits = s.splits;
    await s.splits.record("t1", "p1", "p-1", three());
    await s.splits.approved(plan, "ada").catch(() => undefined);
    expect(seen).toEqual({ kind: "pending" });
    expect(await s.splits.classifyChild("acme/widgets#100", "")).toEqual({ kind: "own", parent: "acme/widgets#1" });
  });
});

describe("TaskSplits: Angebot im Planer-Job (claimFor) und Fähigkeit", () => {
  it("aus: kein Angebot", async () => {
    expect(await setup({ mode: "off" }).splits.claimFor(task(), project)).toBeUndefined();
  });
  it("suggest mit Tracker, der es kann: maxChildren, kein Teil-Ticket, kein Epic", async () => {
    expect(await setup().splits.claimFor(task(), project)).toEqual({ maxChildren: 6, child: false, epic: false });
  });
  it("Aufgabe aus dem Chat: kein Angebot (es gibt kein Eltern-Ticket)", async () => {
    expect(await setup().splits.claimFor(task({ source: { kind: "chat" } }), project)).toBeUndefined();
  });
  it("Tracker ohne die Methoden oder ohne Fähigkeit: kein Angebot (Rückfall auf einen normalen Plan, Warnung)", async () => {
    const a = setup({ provider: { addBlocker: undefined } });
    expect(await a.splits.claimFor(task(), project)).toBeUndefined();
    const b = setup({ caps: { blockers: false } });
    expect(await b.splits.claimFor(task(), project)).toBeUndefined();
    expect(b.warn).toHaveBeenCalled();
    expect(await setup({ provider: "none" }).splits.claimFor(task(), project)).toBeUndefined();
  });
  it("assertCanEnable: nennt den Grund", async () => {
    await expect(setup({ caps: { subIssues: false } }).splits.assertCanEnable(project)).rejects.toThrow(/planning.split lässt sich nicht einschalten/);
    await expect(setup({ provider: { createIssue: undefined } }).splits.assertCanEnable(project)).rejects.toThrow(/createIssue/);
    await expect(setup().splits.assertCanEnable(project)).resolves.toBeUndefined();
    await expect(setup().splits.assertCanEnable({ ...project, trackerPlugin: undefined } as unknown as Project)).rejects.toThrow(/Ticketsystem/);
  });
  it("Teil-Ticket (Marker beim Annehmen) und Epic-Label werden gemerkt", async () => {
    const s = setup();
    await s.splits.noteIntake("t2", { body: `Text\n<!-- ${childMarker("acme/widgets#1", 2)} -->`, labels: [] });
    await s.splits.noteIntake("t3", { body: "Text", labels: ["Quine:Epic"] });
    await s.splits.noteIntake("t4", { body: "Text", labels: ["bug"] });
    expect(await s.splits.isChild("t2")).toBe(true);
    expect(await s.splits.claimFor(task({ id: "t2" }), project)).toMatchObject({ child: true, epic: false });
    expect(await s.splits.claimFor(task({ id: "t3" }), project)).toMatchObject({ child: false, epic: true });
    expect(await s.splits.claimFor(task({ id: "t4" }), project)).toMatchObject({ child: false, epic: false });
  });
});
