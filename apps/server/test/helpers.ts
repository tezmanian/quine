import { cpSync, existsSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { rm as rmAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach } from "vitest";
import type { CheckRun, ReviewFeedback, FactoryEvent, Job, Logger, Plan, Project, Run } from "@quine/plugin-sdk";
import { createApp } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";
import { silentLogger } from "../src/log.js";
import type { SettingDef } from "../src/settings.js";
import { startQuine, type Quine } from "../src/quine.js";
import type { TaskView } from "../src/views.js";
import type { ClaimResult } from "../src/worker-service.js";

export const TOKEN = "test-worker-token";

const dirs: string[] = [];
const links: string[] = [];
const started: Quine[] = [];

/** Zustand des Fake-SCM-Plugins (test/fixtures/plugins/scm-fake); liegt in globalThis, weil der Plugin-Host es per Import lädt. */
export interface FakeScmState {
  calls: ({ method: string } & Record<string, unknown>)[];
  prStates: Record<number, "open" | "merged" | "closed">;
  /** `PullRequest.mergeable` je PR-Nummer (Entscheidung 0027); fehlt = unbekannt */
  /** `listPullRequestFiles` wirft (Test: Dateistand nicht lesbar) */
  filesFail?: boolean;
  mergeable?: Record<number, boolean>;
  nextNumber: number;
  openError?: string;
  /** `openPullRequest` scheitert nur für diese Repo-URLs (PR-Gruppe) */
  openErrorFor?: Record<string, string>;
  getError?: string;
  commentError?: string;
  /** CI-Methoden (Entscheidung 0022): siehe test/fixtures/plugins/scm-fake */
  withChecks?: boolean;
  noRerun?: boolean;
  noCommitRerun?: boolean;
  commitRerunError?: string;
  /** Rückgabe von `rerunCommitChecks` (Zahl neu gestarteter Läufe); ohne Wert wie ein älterer Plugin-Stand */
  commitRerunCount?: number;
  onCommitRerun?: (sha: string) => void;
  checks?: Record<number, { headSha: string; runs: CheckRun[] }>;
  logs?: Record<string, string>;
  /** Annotations je Lauf-ID (`getCheckAnnotations`, Zusatzmethode außerhalb des SDK); `noAnnotations` lässt die Methode weg */
  annotations?: Record<string, { title?: string; message: string; path?: string; level: string }[]>;
  annotationsError?: string;
  noAnnotations?: boolean;
  checksErrorFor?: Record<number, string>;
  logError?: string;
  rerunError?: string;
  rerunStatus?: number;
  onRerun?: () => void;
  /** Review (Entscheidung 0022, Baustein B): siehe test/fixtures/plugins/scm-fake */
  withReviews?: boolean;
  reviews?: Record<number, ReviewFeedback[]>;
  reviewsError?: string;
  /** Auto-Merge (Entscheidung 0030): siehe test/fixtures/plugins/scm-fake */
  withMerge?: boolean;
  files?: Record<number, string[]>;
  /** Mit scmWithMerge: `getPullRequestDiff` (Diff je PR-Nummer); fehlt beides = Methode fehlt */
  withDiff?: boolean;
  diffs?: Record<number, unknown>;
  diffError?: string;
  commitChecks?: Record<string, CheckRun[]>;
  /** Mit scmWithMerge: `compareCommits` (geänderte Dateien je `<base>..<head>`); fehlt = Methode fehlt */
  compare?: Record<string, string[]>;
  commitChecksError?: string;
  /** SHA des Kopfes des Standard-Branches; Standard 40 × a; mit scmWithMerge */
  mainHead?: string;
  mainHeadError?: string;
  /** Ohne `getBranchHead` (wie die echten Plugins) */
  noMainHead?: boolean;
  behind?: Record<number, number>;
  /** Dateien von main seit der Merge-Basis je PR (mit scmWithStaleness) */
  mainFiles?: Record<number, string[]>;
  /** Mit scmWithBaseCompare: `compareToBase` liefert `result` oder wirft `error` */
  baseCompare?: { result?: unknown; error?: string };
  /** `staleness` meldet abgeschnittene Listen */
  stalenessTruncated?: boolean;
  mergeError?: { status: number; message: string };
  mergeSha?: string;
  merged?: number[];
  headAtMerge?: Record<number, string>;
  onMerge?: (number: number) => void;
}
export const scmState = (): FakeScmState => (globalThis as unknown as { __fakeScm: FakeScmState }).__fakeScm;

/** Zustand des Fake-Tracker-Plugins (test/fixtures/plugins/tracker-fake): Issues, Aufrufe und einstellbare Fehler. */
export interface FakeIssue {
  /** Tracker-Projekt (`owner/name`), zu dem das Issue gehört */
  project: string;
  externalId: string;
  url: string;
  title: string;
  body: string;
  labels: string[];
  updatedAt: string;
}
export interface FakeTrackerState {
  issues: FakeIssue[];
  calls: ({ method: string } & Record<string, unknown>)[];
  listError?: string | undefined;
  /** listIssues liefert mit `since` nur Issues, deren updatedAt ab `since` liegt (wie der echte Tracker) */
  respectSince?: boolean;
  /** Fehler nur für ein Tracker-Projekt (`owner/name`) */
  listErrorFor?: Record<string, string>;
  setStatusError?: string | undefined;
  linkError?: string | undefined;
  commentError?: string | undefined;
  /** Kommentare und Label-Ereignisse je externalId (für listComments/listLabelEvents) */
  comments?: Record<string, { id: string; author: string; body: string; createdAt: string }[]>;
  labelEvents?: Record<string, { label: string; actor: string; action: "added" | "removed"; at: string }[]>;
  listCommentsError?: string | undefined;
  listLabelEventsError?: string | undefined;
  /** Blocker je externalId (für listBlockers) und ein Fehler dafür */
  blockers: Record<string, { externalId: string; closed: boolean; closeReason?: "completed" | "not_planned" }[]>;
  listBlockersError?: string | undefined;
  /** Der Tracker hat listBlockers nicht (muss vor dem Start von `setup` gelten: siehe `SetupOptions.trackerWithoutBlockers`) */
  noListBlockers?: boolean;
  /** Der Tracker bietet die Zusatzmethoden (Tickets anlegen, Sub-Issues, Blocker, Suche) an; muss vor dem Start von `setup` gelten (`SetupOptions.trackerWithExtensions`) */
  withExtensions?: boolean;
  /** Fähigkeiten, die `capabilities()` meldet (Standard: alle drei an) */
  extensionCaps?: { createIssue?: boolean; subIssues?: boolean; blockers?: boolean };
  /** Angelegte Tickets, Sub-Issues (`parent>child`) und Blocker (`ticket<blocker`) */
  created?: { project: string; externalId: string; url: string; title: string; body: string; labels: string[]; milestone?: string }[];
  subIssues?: string[];
  blockLinks?: string[];
  /** createIssue scheitert, wenn schon so viele Tickets angelegt sind */
  createFailAfter?: number | undefined;
  /** Meilenstein des Eltern-Tickets */
  milestone?: string;
  /** Der Tracker hat listComments und listLabelEvents nicht (muss vor dem Start von `setup` gelten: siehe `SetupOptions.trackerWithoutLabelDecision`) */
  noLabelDecision?: boolean;
  /** setStatus ändert die Labels der Issues wie das GitHub-Plugin (`quine:<status>`); Standard an, `false` schaltet es ab */
  applyStatusLabels?: boolean;
  /** Der Tracker kann Tickets anlegen (`capabilities`, `createIssue`); muss vor dem Start von `setup` gelten: siehe `SetupOptions.trackerWithCreateIssue` */
  withCreateIssue?: boolean;
  createIssueError?: string | undefined;
  /** `capabilities` wirft (Fähigkeitsprobe scheitert, z. B. Ratenlimit) */
  capabilitiesError?: string | undefined;
  /** `capabilities` meldet `createIssue: false` */
  noCreateIssueCapability?: boolean;
}

/** Zustand des Fake-Chat-Plugins (test/fixtures/plugins/chat-fake): gesendete Antworten und der angemeldete Empfänger */
export interface FakeChatState {
  sent: { ref: string; text: string; buttons?: { id: string; label: string }[] | undefined }[];
  handler?: ((event: import("../src/chat-extensions.js").ChatInbound) => Promise<void>) | undefined;
  /** Zahl der Aufrufe von `onMessage` (An- und Abmelden) */
  registrations: number;
  buttons?: boolean;
  replyError?: string | undefined;
}
export const chatState = (): FakeChatState => (globalThis as unknown as { __fakeChat: FakeChatState }).__fakeChat;
export const trackerState = (): FakeTrackerState => (globalThis as unknown as { __fakeTracker: FakeTrackerState }).__fakeTracker;

/** Konto des Fake-Auth-Plugins (test/fixtures/plugins/auth-fake): Schlüssel ist der Code (redirect) bzw. der Benutzername (form). */
export interface FakeAuthState {
  accounts: Record<string, { subject: string; login?: string; name?: string; email?: string; groups?: string[] }>;
  calls: ({ method: string } & Record<string, unknown>)[];
  startError?: string | undefined;
  completeError?: string | undefined;
  /** fester state statt eines neuen je Aufruf */
  fixedState?: string | undefined;
  counter: number;
}
export const authFakeState = (): FakeAuthState => (globalThis as unknown as { __fakeAuth: FakeAuthState }).__fakeAuth;

export const UI_TOKEN = "test-ui-token";

const here = dirname(fileURLToPath(import.meta.url));

/** Plugin-Ordner für die Tests: das echte Storage-Plugin und das Fake-SCM-Plugin. */
export function pluginsDir(withAuth: boolean, extra: readonly string[] = [], withLocal = false): string {
  const dir = mkdtempSync(join(tmpdir(), "quine-server-plugins-"));
  dirs.push(dir);
  // Der Plugin-Host folgt keinen Verknüpfungen: das Storage-Plugin wird kopiert, nur seine Abhängigkeiten (node_modules) verknüpft.
  const real = resolve(here, "..", "..", "..", "plugins", "storage-sqlite");
  const copy = join(dir, "storage-sqlite");
  for (const name of ["quine-plugin.json", "package.json", "dist", "drizzle"]) cpSync(join(real, name), join(copy, name), { recursive: true });
  const link = join(copy, "node_modules");
  symlinkSync(join(real, "node_modules"), link, "junction");
  links.push(link);
  cpSync(join(here, "fixtures", "plugins", "scm-fake"), join(dir, "scm-fake"), { recursive: true });
  cpSync(join(here, "fixtures", "plugins", "tracker-fake"), join(dir, "tracker-fake"), { recursive: true });
  for (const name of extra) cpSync(join(here, "fixtures", "plugins", name), join(dir, name), { recursive: true });
  if (withLocal) {
    // Das echte Plugin auth-local (gebaut, wie das Storage-Plugin); es braucht außer den SDK-Typen nichts.
    const local = resolve(here, "..", "..", "..", "plugins", "auth-local");
    for (const name of ["quine-plugin.json", "package.json", "dist"]) cpSync(join(local, name), join(dir, "auth-local", name), { recursive: true });
  }
  if (withAuth) cpSync(join(here, "fixtures", "plugins", "auth-fake"), join(dir, "auth-fake"), { recursive: true });
  return dir;
}

/** Ergebnis eines build-Jobs, wie der Worker es meldet: der gepushte Branch. */
export const pushResult = (taskId: string, extra: Record<string, unknown> = {}): { push: { branch: string; commit: string }; summary?: string } & Record<string, unknown> => ({
  push: { branch: `quine/${taskId}`, commit: "a".repeat(40) },
  ...extra,
});

export interface RemoveTreeOptions {
  /** Zusätzliche Versuche nach dem ersten (Standard 20) */
  retries?: number;
  /** Wartezeit zwischen den Versuchen in ms (Standard 250) */
  delayMs?: number;
  warn?: (message: string) => void;
  /** Löschfunktion (für Tests austauschbar) */
  rm?: (dir: string) => Promise<void>;
}

const TRANSIENT = new Set(["ENOTEMPTY", "EBUSY", "EPERM"]);

/**
 * Löscht ein Test-Verzeichnis. Wächst es währenddessen noch (nachlaufende Schreibvorgänge), wird bei ENOTEMPTY/EBUSY/EPERM erneut versucht.
 * Bleibt es danach belegt, wird nur gewarnt, andere Fehler werden weitergeworfen.
 */
export async function removeTree(dir: string, opts: RemoveTreeOptions = {}): Promise<boolean> {
  const { retries = 20, delayMs = 250, warn = (m: string) => console.warn(m) } = opts;
  const rm = opts.rm ?? ((d: string) => rmAsync(d, { recursive: true, force: true }));
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(dir);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === undefined || !TRANSIENT.has(code)) throw e;
      if (attempt >= retries) {
        warn(`Test-Verzeichnis ${dir} konnte nicht gelöscht werden (${code}) nach ${attempt + 1} Versuchen`);
        return false;
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

afterEach(async () => {
  for (const q of started.splice(0)) await q.close();
  // nachlaufende Schreibvorgänge der Handler abschließen lassen
  await new Promise<void>((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 20));
  for (const l of links.splice(0)) {
    try {
      unlinkSync(l);
    } catch {
      // schon weg
    }
  }
  // parallel mit kleinerem Budget (~2,5 s insgesamt), damit das hookTimeout auch im Hängefall nicht reißt
  await Promise.all(dirs.splice(0).map((d) => removeTree(d, { retries: 10 })));
});

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "quine-server-"));
  dirs.push(dir);
  return dir;
}

/** JSON, sonst der Text selbst (z. B. der CSV-Export) */
const parseJsonOrText = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface Reply<T = unknown> {
  status: number;
  json: T;
  res: Response;
}

export interface Harness {
  quine: Quine;
  dataDir: string;
  /** Zustand des Fake-SCM-Plugins (Aufrufe, Zustände der Pull Requests, Fehler) */
  scm: FakeScmState;
  /** Zustand des Fake-Tracker-Plugins (Issues, Aufrufe, Fehler) */
  tracker: FakeTrackerState;
  /** Alle Ereignisse des Event-Bus seit dem Start */
  events: FactoryEvent[];
  /** Alles, was der Server auf die Konsole geschrieben hat (Einmalpasswörter), nicht der Logger */
  consoleOutput: string[];
  /** Beliebiger Aufruf mit eigenen Headern. */
  request<T = unknown>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Reply<T>>;
  /** Ruft die REST-API auf (ohne Token). */
  api<T = unknown>(method: string, path: string, body?: unknown): Promise<Reply<T>>;
  /** Ruft die Worker-API auf; `token: null` lässt den Header weg. */
  worker<T = unknown>(path: string, body?: unknown, token?: string | null): Promise<Reply<T>>;
  /**
   * `POST /worker/runs/:id/events` mit den Headern des Workers (Job-ID und Sperr-Token aus dem `claim`).
   * `over` überschreibt einzelne Angaben; `null` lässt einen Header weg.
   */
  sendEvents<T = unknown>(
    claim: { run: { id: string }; job: { id: string; lockToken?: string | undefined } } | undefined,
    body: unknown,
    over?: { runId?: string; jobId?: string | null; lockToken?: string | null; token?: string | null },
  ): Promise<Reply<T>>;
  // ---- Abkürzungen
  project(over?: Record<string, unknown>): Promise<Project>;
  task(projectId: string, over?: Record<string, unknown>): Promise<TaskView>;
  /** `POST /worker/claim`; `capabilities` ist der Header `x-quine-capabilities` (Standard `ci-hold`, `null` = wie ein älterer Worker, Entscheidung 0045) */
  claim(body?: Record<string, unknown>, capabilities?: string | null): Promise<ClaimResult | undefined>;
  /** Plan-Job abholen und mit einem Plan abschließen: Aufgabe steht danach in `awaiting-approval` (bzw. `queued` im Autopilot). */
  planned(taskId: string): Promise<{ plan?: Plan; claim: ClaimResult }>;
  /** Wie `planned`, dazu Freigabe (und Start in `suggest`): Aufgabe steht in `queued`. */
  queued(taskId: string): Promise<void>;
  getTask(id: string): Promise<TaskView>;
  getRun(id: string): Promise<Run>;
}

export interface SetupOptions {
  config?: Partial<ServerConfig>;
  env?: Record<string, string>;
  now?: () => Date;
  /** Der Fake-Tracker hat keine Methoden für die Freigabe per Label */
  trackerWithoutLabelDecision?: boolean;
  /** Das Fake-SCM hat `getChecks`, `getCheckLog` und `rerunFailedChecks` (ohne diese Option nicht) */
  scmWithChecks?: boolean;
  /** Das Fake-SCM hat zusätzlich `mergePullRequest`, `listPullRequestFiles`, `getCommitChecks` und `commitsBehindBase` (mit Checks und Reviews) */
  scmWithMerge?: boolean;
  /** Mit scmWithMerge: das Fake-SCM hat `getPullRequestDiff` (Werte über `scmState().diffs`) */
  scmWithDiff?: boolean;
  /** Mit scmWithMerge: zusätzlich `staleness` (Dateilisten von PR und main) */
  scmWithStaleness?: boolean;
  /** Mit scmWithMerge: aber ohne `getBranchHead` */
  scmWithoutMainHead?: boolean;
  /** Mit scmWithMerge: aber ohne `rerunCommitChecks` */
  scmWithoutCommitRerun?: boolean;
  /** Das Fake-SCM hat `compareToBase` (Hinweis auf neue Version; Werte über `scmState().baseCompare`) */
  scmWithBaseCompare?: boolean;
  /** Anderes Git für den Verbindungstest der Repos (`POST /projects/:id/repos/check`) */
  repoCheckGit?: import("../src/repo-check.js").GitRunner;
  /** Andere `fetch`-Funktion und Zeitlimit für den Verbindungstest der Plugins (`POST /api/plugins/<name>/check`) */
  pluginCheckFetch?: typeof fetch;
  pluginCheckTimeoutMs?: number;
  /** Das Fake-SCM hat `listReviewFeedback` */
  scmWithReviews?: boolean;
  /** Mit `scmWithChecks`: aber ohne `rerunFailedChecks` */
  scmWithoutRerun?: boolean;
  /** Mit scmWithMerge: das Fake-SCM hat `compareCommits` (Werte über `scmState().compare`) */
  scmWithCompare?: boolean;
  /** Der Fake-Tracker kann Tickets anlegen (`capabilities` und `createIssue`) */
  trackerWithCreateIssue?: boolean;
  /** Der Fake-Tracker hat `listBlockers` nicht */
  trackerWithoutBlockers?: boolean;
  /** Der Fake-Tracker bietet createIssue, addSubIssue, addBlocker, getMilestone und findIssueByMarker an */
  trackerWithExtensions?: boolean;
  /** Weitere Plugins aus test/fixtures/plugins (z. B. `needs-secret`) im Plugin-Ordner */
  extraPlugins?: readonly string[];
  /** Logger des Servers (Standard: stumm) */
  logger?: Logger;
  /** Register der Einstellungen (Standard: das echte) */
  settingsRegistry?: readonly SettingDef[];
  /** Neue Projekte bekommen `review.changes = auto` (im Test Standard: aus) */
  seedProjectDefaults?: boolean;
  /**
   * Lädt das Fake-Auth-Plugin mit dieser Konfiguration (`variant`, `allowedUsers`, `allowedGroups`); setzt ein UI-Token,
   * falls keins gegeben ist. Ohne diese Option ist kein auth-Plugin aktiv.
   */
  auth?: { variant?: "redirect" | "form"; allowedUsers?: string[]; allowedGroups?: string[] };
  /** Tracker-Plugin → Anbieter der Identität: bindet Ticket-Logins an Benutzer (Entscheidung 0038, Baustein C); nur mit `auth` wirksam */
  ticketIdentityProviders?: Record<string, string>;
  /**
   * Das echte Plugin auth-local liegt im Plugin-Ordner (setzt ein UI-Token). `entry` ist sein Eintrag in plugins.json
   * (ohne `entry` gibt es keinen Eintrag); `params` sind schnellere scrypt-Parameter.
   */
  local?: { entry?: Record<string, unknown>; params?: { ln: number; r: number; p: number } };
}

/** Startet den Server-Kern mit echtem Storage-Plugin (SQLite im Speicher) und baut daraus die HTTP-App. */
export async function setup(options: SetupOptions = {}): Promise<Harness> {
  const dataDir = options.config?.dataDir ?? tempDir();
  if (options.auth) {
    const file = join(dataDir, "plugins.json");
    const current = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
    writeFileSync(file, JSON.stringify({ ...current, "@quine/plugin-auth-fake": { variant: "redirect", ...options.auth } }));
  }
  if (options.local?.entry) {
    const file = join(dataDir, "plugins.json");
    const current = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
    writeFileSync(file, JSON.stringify({ ...current, "@quine/plugin-auth-local": options.local.entry }));
  }
  const consoleOutput: string[] = [];
  (globalThis as unknown as { __fakeAuth?: FakeAuthState }).__fakeAuth = { accounts: {}, calls: [], counter: 0 };
  (globalThis as unknown as { __fakeScm?: FakeScmState }).__fakeScm = { calls: [], prStates: {}, nextNumber: 1, ...(options.scmWithChecks || options.scmWithMerge ? { withChecks: true } : {}), ...(options.scmWithMerge ? { withMerge: true } : {}), ...(options.scmWithDiff ? { withDiff: true } : {}), ...(options.scmWithStaleness ? { withStaleness: true } : {}), ...(options.scmWithoutRerun ? { noRerun: true } : {}), ...(options.scmWithCompare ? { compare: {} } : {}), ...(options.scmWithBaseCompare ? { baseCompare: {} } : {}), ...(options.scmWithoutMainHead ? { noMainHead: true } : {}), ...(options.scmWithoutCommitRerun ? { noCommitRerun: true } : {}), ...(options.scmWithReviews || options.scmWithMerge ? { withReviews: true } : {}) };
  (globalThis as unknown as { __fakeTracker?: FakeTrackerState }).__fakeTracker = { issues: [], calls: [], comments: {}, labelEvents: {}, blockers: {}, ...(options.trackerWithoutLabelDecision ? { noLabelDecision: true } : {}), ...(options.trackerWithoutBlockers ? { noListBlockers: true } : {}), ...(options.trackerWithCreateIssue ? { withCreateIssue: true } : {}), ...(options.trackerWithExtensions ? { withExtensions: true } : {}) };
  (globalThis as unknown as { __fakeChat?: FakeChatState }).__fakeChat = { sent: [], registrations: 0 };
  const quine = await startQuine({
    // Mit auth-Plugin auch dessen Secret: ohne seine Secrets ist ein auth-Plugin nicht aktiv.
    env: { QUINE_WORKER_TOKEN: TOKEN, QUINE_PLUGINS_DIR: pluginsDir(options.auth !== undefined, options.extraPlugins, options.local !== undefined), ...(options.auth ? { AUTH_FAKE_SECRET: "fake-secret-fuer-tests" } : {}), ...options.env },
    config: {
      dataDir,
      dbPath: ":memory:",
      retryDelayMs: 0,
      ...(options.auth || options.local ? { uiToken: UI_TOKEN, authFailDelayMs: 0 } : {}),
      ...options.config,
    },
    logger: options.logger ?? silentLogger,
    pluginLogger: () => silentLogger,
    consoleOut: (text) => consoleOutput.push(text),
    ...(options.local?.params ? { credentialOptions: { params: options.local.params } } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.ticketIdentityProviders ? { ticketIdentityProviders: options.ticketIdentityProviders } : {}),
    ...(options.settingsRegistry ? { settingsRegistry: options.settingsRegistry } : {}),
    seedProjectDefaults: options.seedProjectDefaults ?? false,
    ...(options.repoCheckGit ? { repoCheckGit: options.repoCheckGit } : {}),
    ...(options.pluginCheckFetch ? { pluginCheckFetch: options.pluginCheckFetch } : {}),
    ...(options.pluginCheckTimeoutMs ? { pluginCheckTimeoutMs: options.pluginCheckTimeoutMs } : {}),
  });
  started.push(quine);
  const events: FactoryEvent[] = [];
  quine.bus.onAny((e) => events.push(e));
  const app = createApp(quine);

  async function request<T>(method: string, path: string, body: unknown, headers: Record<string, string>): Promise<Reply<T>> {
    const init: RequestInit = { method, headers: { ...headers } };
    if (body !== undefined) {
      init.body = typeof body === "string" ? body : JSON.stringify(body);
      (init.headers as Record<string, string>)["content-type"] = "application/json";
    }
    const res = await app.request(path, init);
    const text = await res.text();
    return { status: res.status, json: (text === "" ? undefined : parseJsonOrText(text)) as T, res };
  }

  const h: Harness = {
    request: (method, path, body, headers = {}) => request(method, path, body, headers),
    quine,
    dataDir,
    scm: scmState(),
    tracker: trackerState(),
    events,
    consoleOutput,
    // Ist ein UI-Token gesetzt, hängt `api` es an; `request` und `worker` schicken genau das, was man ihnen gibt.
    api: (method, path, body) =>
      request(method, path, body, quine.config.uiToken === undefined ? {} : { authorization: `Bearer ${quine.config.uiToken}` }),
    worker: (path, body, token = TOKEN) =>
      request("POST", `/worker${path}`, body, { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...(path === "/claim" ? { "x-quine-capabilities": "ci-hold" } : {}) }),
    sendEvents: (claim, body, over = {}) => {
      const headers: Record<string, string> = {};
      const token = over.token === undefined ? TOKEN : over.token;
      if (token !== null) headers["authorization"] = `Bearer ${token}`;
      const jobId = over.jobId === undefined ? claim?.job.id : over.jobId;
      const lockToken = over.lockToken === undefined ? claim?.job.lockToken : over.lockToken;
      if (jobId !== null && jobId !== undefined) headers["x-quine-job-id"] = jobId;
      if (lockToken !== null && lockToken !== undefined) headers["x-quine-lock-token"] = lockToken;
      return request("POST", `/worker/runs/${over.runId ?? claim?.run.id}/events`, body, headers);
    },
    async project(over = {}) {
      const r = await h.api<Project>("POST", "/api/projects", {
        name: "Testprojekt",
        repoUrl: "https://example.test/repo.git",
        scmPlugin: "@quine/plugin-scm-fake",
        ...over,
      });
      if (r.status !== 201) throw new Error(`Projekt anlegen: ${r.status} ${JSON.stringify(r.json)}`);
      return r.json;
    },
    async task(projectId, over = {}) {
      const r = await h.api<TaskView>("POST", "/api/tasks", { projectId, title: "Etwas bauen", body: "Details", ...over });
      if (r.status !== 201) throw new Error(`Aufgabe anlegen: ${r.status} ${JSON.stringify(r.json)}`);
      return r.json;
    },
    async claim(body = {}, capabilities = "ci-hold") {
      const r = await request<ClaimResult>("POST", "/worker/claim", body, { authorization: `Bearer ${TOKEN}`, ...(capabilities === null ? {} : { "x-quine-capabilities": capabilities }) });
      if (r.status === 204) return undefined;
      if (r.status !== 200) throw new Error(`claim: ${r.status} ${JSON.stringify(r.json)}`);
      return r.json;
    },
    async planned(taskId) {
      const claim = await h.claim({ kinds: ["plan"] });
      if (!claim || claim.task.id !== taskId) throw new Error(`Erwartet Plan-Job für ${taskId}, bekam ${claim?.task.id}`);
      const r = await h.worker<{ planId: string }>(`/jobs/${claim.job.id}/complete`, {
        lockToken: claim.job.lockToken,
        result: { plan: { summary: "Plan", steps: ["a", "b"], files: ["src/a.ts"], tests: ["test/a.test.ts"] } },
      });
      if (r.status !== 200) throw new Error(`complete: ${r.status} ${JSON.stringify(r.json)}`);
      const plan = await quine.storage.plans.get(r.json.planId);
      return { claim, ...(plan ? { plan } : {}) };
    },
    async queued(taskId) {
      const { plan } = await h.planned(taskId);
      const task = await h.getTask(taskId);
      if (task.status === "queued") return; // Autopilot
      const a = await h.api("POST", `/api/plans/${plan?.id}/approve`, {});
      if (a.status !== 200) throw new Error(`approve: ${a.status} ${JSON.stringify(a.json)}`);
      if ((await h.getTask(taskId)).status === "approved") {
        const s = await h.api("POST", `/api/tasks/${taskId}/start`);
        if (s.status !== 200) throw new Error(`start: ${s.status} ${JSON.stringify(s.json)}`);
      }
    },
    async getTask(id) {
      return (await h.api<TaskView>("GET", `/api/tasks/${id}`)).json;
    },
    async getRun(id) {
      return (await h.api<Run>("GET", `/api/runs/${id}`)).json;
    },
  };
  return h;
}

export const lockToken = (job: Job): string => {
  if (!job.lockToken) throw new Error("Job ohne lockToken");
  return job.lockToken;
};

/** Ereignisse eines Typs, in Reihenfolge. */
export function ofType<T extends FactoryEvent["type"]>(events: FactoryEvent[], type: T): Extract<FactoryEvent, { type: T }>[] {
  return events.filter((e): e is Extract<FactoryEvent, { type: T }> => e.type === type);
}

/** `task.status`-Ereignisse einer Aufgabe als `via→status`. */
export function transitions(events: FactoryEvent[], taskId: string): string[] {
  return ofType(events, "task.status")
    .filter((e) => e.taskId === taskId)
    .map((e) => `${e.via}→${e.status}`);
}

/** Ruft die API mit UI-Token und (optional) Sitzungstoken auf. */
export function asSession(h: Harness, sessionToken: string | undefined): <T = unknown>(method: string, path: string, body?: unknown) => Promise<Reply<T>> {
  return (method, path, body) =>
    h.request(method, path, body, {
      authorization: `Bearer ${h.quine.config.uiToken}`,
      ...(sessionToken === undefined ? {} : { "x-quine-session": sessionToken }),
    });
}

export interface LoginReply {
  sessionToken: string;
  expiresAt: string;
  user: { id: string; displayName: string; role: string; disabled: boolean };
}

/** Meldet ein Konto des Fake-Plugins an (Redirect: start, dann complete mit state; Formular: complete mit Benutzer und Passwort). */
export async function loginAs(h: Harness, key: string, variant: "redirect" | "form" = "redirect"): Promise<Reply<LoginReply>> {
  const api = asSession(h, undefined);
  const callbackUrl = "https://quine.example.test/auth/callback/fake";
  if (variant === "form") return api<LoginReply>("POST", "/api/auth/fake/complete", { input: { user: key, password: `pw-${key}` }, callbackUrl });
  const started = await api<{ kind: string; state: string }>("POST", "/api/auth/fake/start", { callbackUrl });
  if (started.status !== 200) return started as unknown as Reply<LoginReply>;
  return api<LoginReply>("POST", "/api/auth/fake/complete", { input: { code: key, state: started.json.state }, callbackUrl });
}

/**
 * Wie `setup`, aber der Server (samt Plugin-Ordner und Datenordner) überlebt die Tests einer Datei: für `beforeAll`, wenn sich die Tests
 * nicht gegenseitig beeinflussen (je Test eigene Daten). Das Aufräumen nach jedem Test (`afterEach`) lässt ihn in Ruhe; `dispose()` in `afterAll`.
 */
export async function setupShared(options: SetupOptions = {}): Promise<{ h: Harness; dispose: () => Promise<void> }> {
  const before = { dirs: dirs.length, links: links.length, started: started.length };
  const h = await setup(options);
  const ownDirs = dirs.splice(before.dirs);
  const ownLinks = links.splice(before.links);
  const ownStarted = started.splice(before.started);
  return {
    h,
    dispose: async () => {
      for (const q of ownStarted) await q.close();
      for (const l of ownLinks) {
        try {
          unlinkSync(l);
        } catch {
          // schon weg
        }
      }
      await Promise.all(ownDirs.map((d) => removeTree(d, { retries: 10 })));
    },
  };
}
