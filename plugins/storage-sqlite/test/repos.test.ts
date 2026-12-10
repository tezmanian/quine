import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { StorageProvider } from "@quine/plugin-sdk";
import { NotFoundError } from "../src/index.js";
import { connect, evidence, openStorage, plan, project, run, seedParents, task, tempDbPath } from "./helpers.js";

describe("Verbindung und Migration", () => {
  it("schaltet WAL und Fremdschlüssel ein", async () => {
    const path = tempDbPath();
    const storage = await openStorage({ path });
    // Zweite Verbindung: journal_mode ist eine Eigenschaft der Datei, foreign_keys der Verbindung.
    const raw = new Database(path, { readonly: true });
    expect(raw.pragma("journal_mode", { simple: true })).toBe("wal");
    raw.close();
    await expect(storage.tasks.insert(task({ projectId: "gibt-es-nicht" }))).rejects.toThrow(/FOREIGN KEY/);
  });

  it("legt alle Tabellen an; migrate() ist wiederholbar", async () => {
    const path = tempDbPath();
    const storage = await openStorage({ path });
    await storage.migrate();
    await storage.migrate();
    const raw = new Database(path, { readonly: true });
    const names = raw
      .prepare("select name from sqlite_master where type = 'table' and name not like '\\_\\_%' escape '\\' and name not like 'sqlite_%' order by name")
      .all()
      .map((r) => (r as { name: string }).name);
    expect(names).toEqual(["auth_states", "evidence", "jobs", "plans", "projects", "runs", "sessions", "tasks", "user_credentials", "user_identities", "users"]);
    expect(raw.prepare("select count(*) as n from __drizzle_migrations").get()).toEqual({ n: 6 });
    raw.close();
  });

  it("legt fehlende Ordner für die Datei an und behält Daten über Neustarts", async () => {
    const dir = tempDbPath().replace(/factory\.db$/, "");
    const path = `${dir}tief/im/baum/quine.db`;
    const first = await openStorage({ path });
    await first.projects.insert(project());
    first.close();
    const second = connect({ path });
    await second.migrate();
    await expect(second.projects.get(project().id)).resolves.toEqual(project());
  });

  it("hat die Kennung sqlite", async () => {
    expect((await openStorage()).id).toBe("sqlite");
  });
});

describe("projects", () => {
  it("insert, get, list, update", async () => {
    const s = await openStorage();
    const p = project({ trackerPlugin: "@quine/plugin-github-issues" });
    await expect(s.projects.insert(p)).resolves.toEqual(p);
    await expect(s.projects.get(p.id)).resolves.toEqual(p);
    await expect(s.projects.get("unbekannt")).resolves.toBeUndefined();

    const q = project({ id: "00000000-0000-7000-8000-000000000002", name: "Zweites", automation: "autopilot" });
    await s.projects.insert(q);
    expect((await s.projects.list()).map((x) => x.id)).toEqual([p.id, q.id]); // Einfügereihenfolge
    expect(await s.projects.list({ automation: "autopilot" })).toEqual([q]);
    expect(await s.projects.list({ automation: "autopilot", name: "anders" })).toEqual([]);
    expect((await s.projects.list({ name: undefined })).length).toBe(2); // undefined = kein Filter

    const updated = await s.projects.update(p.id, { name: "Umbenannt", maxParallelRuns: 5 });
    expect(updated).toEqual({ ...p, name: "Umbenannt", maxParallelRuns: 5 });
    expect(await s.projects.get(p.id)).toEqual(updated);
    expect(await s.projects.get(q.id)).toEqual(q); // andere unverändert
  });

  it("list: orderBy und limit", async () => {
    const s = await openStorage();
    await s.projects.insert(project({ id: "a", name: "C" }));
    await s.projects.insert(project({ id: "b", name: "A" }));
    await s.projects.insert(project({ id: "c", name: "B" }));
    expect((await s.projects.list({}, { orderBy: "name" })).map((x) => x.id)).toEqual(["b", "c", "a"]);
    expect((await s.projects.list({}, { orderBy: "name", limit: 2 })).map((x) => x.id)).toEqual(["b", "c"]);
    expect(await s.projects.list({}, { limit: 0 })).toEqual([]);
    await expect(s.projects.list({}, { limit: -1 })).rejects.toThrow(RangeError);
    await expect(s.projects.list({ nope: 1 } as never)).rejects.toThrow(/unbekanntes Feld/);
  });

  it("doppelte ID und unbekannte Felder werden abgelehnt, unbekannte ID beim Update ebenso", async () => {
    const s = await openStorage();
    await s.projects.insert(project());
    await expect(s.projects.insert(project())).rejects.toThrow(/UNIQUE|PRIMARY/);
    await expect(s.projects.insert({ ...project({ id: "x" }), extra: 1 } as never)).rejects.toThrow(/unbekanntes Feld/);
    await expect(s.projects.update("unbekannt", { name: "x" })).rejects.toBeInstanceOf(NotFoundError);
    await expect(s.projects.update(project().id, { id: "anders" })).rejects.toThrow(/id darf nicht/);
    await expect(s.projects.update(project().id, { nope: 1 } as never)).rejects.toThrow(/unbekanntes Feld/);
  });

  it("optionale Felder: weglassen, setzen, mit undefined nicht anfassen", async () => {
    const s = await openStorage();
    const p = await s.projects.insert(project());
    expect("trackerPlugin" in p).toBe(false);
    const withTracker = await s.projects.update(p.id, { trackerPlugin: "t" });
    expect(withTracker.trackerPlugin).toBe("t");
    expect((await s.projects.update(p.id, { trackerPlugin: undefined })).trackerPlugin).toBe("t");
  });
});

describe("tasks", () => {
  it("speichert JSON-Felder verlustfrei (Umlaute, Anführungszeichen, verschachtelt)", async () => {
    const s = await openStorage();
    await s.projects.insert(project());
    const t = task();
    await s.tasks.insert(t);
    expect(await s.tasks.get(t.id)).toEqual(t);
  });

  it("legt Arrays und Objekte als JSON-Text und Zeitstempel als ISO-Text ab", async () => {
    const path = tempDbPath();
    const s = await openStorage({ path });
    await s.projects.insert(project());
    await s.tasks.insert(task());
    const raw = new Database(path, { readonly: true });
    const row = raw.prepare("select source, depends_on, created_at, priority from tasks").get() as Record<string, unknown>;
    expect(JSON.parse(row["source"] as string)).toEqual(task().source);
    expect(row["depends_on"]).toBe(JSON.stringify(task().dependsOn));
    expect(row["created_at"]).toBe("2026-12-06T08:00:00.000Z");
    expect(row["priority"]).toBe(1);
    raw.close();
  });

  it("filtert nach Projekt und Status, sortiert nach Priorität", async () => {
    const s = await openStorage();
    await s.projects.insert(project());
    await s.projects.insert(project({ id: "p2" }));
    await s.tasks.insert(task({ id: "t1", priority: 2, status: "queued" }));
    await s.tasks.insert(task({ id: "t2", priority: 0, status: "queued" }));
    await s.tasks.insert(task({ id: "t3", priority: 1, status: "done", projectId: "p2" }));
    expect((await s.tasks.list({ status: "queued" }, { orderBy: "priority" })).map((x) => x.id)).toEqual(["t2", "t1"]);
    expect((await s.tasks.list({ projectId: "p2" })).map((x) => x.id)).toEqual(["t3"]);
    // JSON-Felder lassen sich über ihren Inhalt filtern.
    expect((await s.tasks.list({ source: task().source })).length).toBe(3);
  });

  it("update ändert Status und Zeitstempel, JSON-Felder werden ersetzt", async () => {
    const s = await openStorage();
    await seedParents(s);
    const u = await s.tasks.update(task().id, { status: "planning", updatedAt: "2026-12-06T09:00:00.000Z", dependsOn: [] });
    expect(u).toEqual({ ...task(), status: "planning", updatedAt: "2026-12-06T09:00:00.000Z", dependsOn: [] });
  });

  it("verlangt ein vorhandenes Projekt", async () => {
    const s = await openStorage();
    await expect(s.tasks.insert(task())).rejects.toThrow(/FOREIGN KEY/);
  });
});

describe("plans", () => {
  it("insert, get, list, update inklusive Freigabe", async () => {
    const s = await openStorage();
    await seedParents(s);
    const p = plan();
    await expect(s.plans.insert(p)).resolves.toEqual(p);
    expect("approval" in (await s.plans.get(p.id))!).toBe(false);

    const approval = { by: "betreiber", at: "2026-12-06T09:00:00.000Z", decision: "approved" as const, comment: "ok" };
    const approved = await s.plans.update(p.id, { approval });
    expect(approved).toEqual({ ...p, approval });
    expect(await s.plans.list({ taskId: task().id })).toEqual([approved]);
    expect(await s.plans.list({ taskId: "anderes" })).toEqual([]);
    expect((await s.plans.update(p.id, { steps: ["neu"], risks: ["r"] })).steps).toEqual(["neu"]);
  });

  it("verlangt eine vorhandene Aufgabe", async () => {
    const s = await openStorage();
    await expect(s.plans.insert(plan())).rejects.toThrow(/FOREIGN KEY/);
  });
});

describe("runs", () => {
  it("insert, get, list, update; optionale Zeiten und Zusammenfassung", async () => {
    const s = await openStorage();
    await seedParents(s);
    const r = run();
    await expect(s.runs.insert(r)).resolves.toEqual(r);
    const started = await s.runs.update(r.id, { status: "running", startedAt: "2026-12-06T09:00:00.000Z" });
    expect(started).toEqual({ ...r, status: "running", startedAt: "2026-12-06T09:00:00.000Z" });
    const done = await s.runs.update(r.id, { status: "succeeded", finishedAt: "2026-12-06T09:05:00.000Z", summary: "fertig" });
    expect(done.summary).toBe("fertig");
    await s.runs.insert(run({ id: "r2", phase: "plan", status: "failed" }));
    expect((await s.runs.list({ taskId: task().id })).length).toBe(2);
    expect((await s.runs.list({ status: "failed" })).map((x) => x.id)).toEqual(["r2"]);
  });

  it("pullRequest (Run.pullRequest): wird als JSON gespeichert, gelesen, gefiltert und fehlt, solange keiner da ist", async () => {
    const s = await openStorage();
    await seedParents(s);
    const r = run();
    await s.runs.insert(r);
    expect(await s.runs.get(r.id)).not.toHaveProperty("pullRequest");
    const pr = { number: 7, url: "https://github.com/acme/widgets/pull/7" };
    const updated = await s.runs.update(r.id, { status: "succeeded", pullRequest: pr });
    expect(updated).toMatchObject({ status: "succeeded", pullRequest: pr });
    expect(await s.runs.get(r.id)).toMatchObject({ pullRequest: pr });
    expect((await s.runs.list({ taskId: task().id }))[0]).toMatchObject({ pullRequest: pr });
  });

  it("verlangt eine vorhandene Aufgabe", async () => {
    const s = await openStorage();
    await expect(s.runs.insert(run())).rejects.toThrow(/FOREIGN KEY/);
  });
});

describe("evidence", () => {
  it("insert, get, list, update; Konfidenz bleibt eine Zahl", async () => {
    const s = await openStorage();
    await s.projects.insert(project());
    const e = evidence();
    const stored = await s.evidence.insert(e);
    expect(stored).toEqual(e);
    expect(typeof stored.confidence).toBe("number");
    expect((await s.evidence.update(e.id, { confidence: 1, limits: "alles geprüft" })).confidence).toBe(1);
    await s.evidence.insert(evidence({ id: "e2", confidence: 0.1 }));
    expect((await s.evidence.list({ projectId: project().id }, { orderBy: "confidence" })).map((x) => x.id)).toEqual(["e2", e.id]);
  });

  it("verlangt ein vorhandenes Projekt", async () => {
    const s = await openStorage();
    await expect(s.evidence.insert(evidence())).rejects.toThrow(/FOREIGN KEY/);
  });
});

describe("transaction", () => {
  async function count(s: StorageProvider): Promise<number> {
    return (await s.projects.list()).length;
  }

  it("committet bei Erfolg und gibt das Ergebnis zurück", async () => {
    const s = await openStorage();
    const result = await s.transaction(async (tx) => {
      await tx.projects.insert(project());
      await tx.tasks.insert(task());
      return "ok";
    });
    expect(result).toBe("ok");
    expect(await count(s)).toBe(1);
    expect((await s.tasks.list()).length).toBe(1);
  });

  it("rollt bei Fehler alles zurück und wirft den Fehler weiter", async () => {
    const s = await openStorage();
    await expect(
      s.transaction(async (tx) => {
        await tx.projects.insert(project());
        throw new Error("abgebrochen");
      }),
    ).rejects.toThrow("abgebrochen");
    expect(await count(s)).toBe(0);
    // Danach ist der Speicher wieder normal benutzbar.
    await s.projects.insert(project());
    expect(await count(s)).toBe(1);
  });

  it("rollt auch zurück, wenn ein Datenbankfehler mitten in der Transaktion auftritt", async () => {
    const s = await openStorage();
    await expect(
      s.transaction(async (tx) => {
        await tx.projects.insert(project());
        await tx.tasks.insert(task({ projectId: "gibt-es-nicht" })); // Fremdschlüssel
      }),
    ).rejects.toThrow(/FOREIGN KEY/);
    expect(await count(s)).toBe(0);
  });

  it("verschachtelt: innere Transaktion rollt allein zurück, wenn der Fehler gefangen wird", async () => {
    const s = await openStorage();
    await s.transaction(async (tx) => {
      await tx.projects.insert(project({ id: "a" }));
      await expect(
        tx.transaction(async (inner) => {
          await inner.projects.insert(project({ id: "b" }));
          throw new Error("innen");
        }),
      ).rejects.toThrow("innen");
      await tx.transaction(async (inner) => {
        await inner.projects.insert(project({ id: "c" }));
      });
    });
    expect((await s.projects.list()).map((p) => p.id)).toEqual(["a", "c"]);
  });

  it("fremde Aufrufe warten, bis die Transaktion beendet ist, und sehen nie Zwischenstände", async () => {
    const s = await openStorage();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const tx = s.transaction(async (t) => {
      await t.projects.insert(project());
      await gate;
      throw new Error("zurückgerollt");
    });
    const outsideRead = s.projects.list(); // wird erst nach dem Rollback ausgeführt
    const outsideWrite = s.projects.insert(project({ id: "fremd" }));
    release();
    await expect(tx).rejects.toThrow("zurückgerollt");
    expect(await outsideRead).toEqual([]);
    await outsideWrite;
    expect((await s.projects.list()).map((p) => p.id)).toEqual(["fremd"]);
  });

  it("zwei Transaktionen laufen nacheinander", async () => {
    const s = await openStorage();
    const order: string[] = [];
    await Promise.all(
      ["a", "b", "c"].map((id) =>
        s.transaction(async (tx) => {
          order.push(`start ${id}`);
          await tx.projects.insert(project({ id }));
          await new Promise((r) => setTimeout(r, 5));
          order.push(`ende ${id}`);
        }),
      ),
    );
    expect(order).toEqual(["start a", "ende a", "start b", "ende b", "start c", "ende c"]);
  });

  it("jobs in der Transaktion werden mit zurückgerollt", async () => {
    const s = await openStorage();
    await expect(
      s.transaction(async (tx) => {
        await tx.jobs.enqueue("x", {});
        const claimed = await tx.jobs.claim(["x"], 1000);
        expect(claimed?.status).toBe("locked");
        throw new Error("weg damit");
      }),
    ).rejects.toThrow();
    expect(await s.jobs.claim(["x"], 1000)).toBeUndefined();
  });
});
