"use server";

import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import * as api from "@/lib/api";
import { getT } from "@/i18n/server";
import { LOCALE_COOKIE, isLocale } from "@/i18n/locales";
import { errorText, type Params } from "@/i18n/translate";
import { fieldsFromSchema, parseFormValues, unknownKeys, type FormValues } from "@/lib/config-form";
import { bulkSummary, selectedIds } from "@/lib/archive";
import { pausePatch } from "@/lib/pause";
import { createProjectBody, updateProjectBody } from "@/lib/project-form";
import { patchFromForm, resetPatch } from "@/lib/settings-form";
import { parseConcurrencyInput } from "@/lib/worker-concurrency";
import { ServerError, forwardedForOf } from "@/lib/server-client";
import { AUTH_COOKIE, NEXT_COOKIE, authCookieOptions, callbackUrl, isSecure, nextCookieOptions, packNext, safeNext } from "@/lib/auth";
import { getAuthState } from "@/lib/auth-mode";
import { SESSION_COOKIE, SESSION_TTL_MS, checkPassword, createSessionToken } from "@/lib/session";
import { LOCAL_AUTH_PLUGIN, lacksAdmin, type SettingDef, type UserRoleName } from "@/lib/types";

/** Ergebnis einer Aktion für `useActionState`: Meldung des Servers im Klartext, nie ein Token. */
export interface ActionState {
  ok: boolean;
  message?: string;
  error?: string;
  fieldErrors?: Record<string, string>;
  /** Einmalpasswort (Entscheidung 0023): nur im Zustand der Aktion, einmal angezeigt; nie in Cookie, Speicher oder Adresse */
  oneTimePassword?: string;
  /** Login des Benutzers, zu dem das Einmalpasswort gehört */
  oneTimeFor?: string;
}

/** Text in der Sprache der Anfrage. */
const tr = async (key: string, params?: Params): Promise<string> => (await getT()).t(key, params);

const text = (form: FormData, key: string): string => {
  const v = form.get(key);
  return typeof v === "string" ? v : "";
};

/** Weiterleitungen von Next.js (`redirect()`) sind Ausnahmen und müssen weiter nach oben, nicht als Fehler angezeigt werden. */
const isRedirect = (error: unknown): boolean => typeof error === "object" && error !== null && String((error as { digest?: unknown }).digest ?? "").startsWith("NEXT_REDIRECT");

async function fail(error: unknown): Promise<ActionState> {
  if (isRedirect(error)) throw error;
  if (error instanceof ServerError) {
    const details = Array.isArray(error.details) && error.details.length > 0 ? ` (${error.details.map(String).join("; ")})` : "";
    return { ok: false, error: `${errorText(error, (await getT()).t)}${details}` };
  }
  return { ok: false, error: await tr("actions.unexpected") };
}

export async function createProjectAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  try {
    await api.createProject(createProjectBody(form));
  } catch (error) {
    return await fail(error);
  }
  revalidatePath("/projects");
  return { ok: true, message: await tr("actions.projectCreated") };
}

export async function createTaskAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  let id: string;
  try {
    const task = await api.createTask({
      projectId: text(form, "projectId"),
      title: text(form, "title"),
      body: text(form, "body"),
    });
    id = task.id;
  } catch (error) {
    return await fail(error);
  }
  revalidatePath("/");
  redirect(`/tasks/${id}`);
}

/** Alle Knöpfe der Aufgabenseite: abbrechen, erneut versuchen, starten, Plan freigeben/ablehnen, Änderungen anfordern. */
export async function taskControlAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const action = text(form, "action");
  const taskId = text(form, "taskId");
  const comment = text(form, "comment").trim();
  try {
    switch (action) {
      case "cancel":
      case "retry":
      case "start":
        await api.taskAction(taskId, action, action === "cancel" && comment ? { reason: comment } : {});
        break;
      case "ignore-dependency":
        await api.ignoreDependency(taskId, text(form, "dependencyId"));
        break;
      case "approve":
        await api.approvePlan(text(form, "planId"), comment ? { comment } : {});
        break;
      case "reject":
        if (comment === "") return { ok: false, error: await tr("actions.rejectNeedsComment") };
        await api.rejectPlan(text(form, "planId"), { comment });
        break;
      case "request-changes": {
        if (comment === "") return { ok: false, error: await tr("actions.changesNeedText") };
        const r = await api.requestChanges(taskId, comment);
        revalidatePath(`/tasks/${taskId}`);
        return { ok: true, message: r.prCommented ? await tr("actions.changesRequestedPr") : await tr("actions.changesRequested") };
      }
      default:
        return { ok: false, error: await tr("actions.unknownAction") };
    }
  } catch (error) {
    return await fail(error);
  }
  revalidatePath(`/tasks/${taskId}`);
  revalidatePath("/");
  return { ok: true, message: await tr("actions.done") };
}

export async function savePluginConfigAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const name = text(form, "plugin");
  try {
    // Das Schema holt die Web-Oberfläche selbst vom Server; dem Formular wird nicht vertraut.
    const plugin = (await api.listPlugins()).find((p) => p.name === name);
    if (!plugin) return { ok: false, error: await tr("actions.pluginNotFound", { name }) };
    const fields = fieldsFromSchema(plugin.configSchema);
    const values: FormValues = {};
    for (const field of fields) values[field.key] = field.kind === "boolean" ? (form.get(field.key) === null ? "false" : "true") : text(form, field.key);
    const { config, errors } = parseFormValues(fields, values, (await getT()).t);
    if (Object.keys(errors).length > 0) return { ok: false, error: await tr("actions.checkFields"), fieldErrors: errors };
    // Werte, die das Schema nicht kennt (z. B. vom Betreiber von Hand eingetragen), bleiben erhalten.
    const current = await api.getPluginConfig(name);
    for (const key of unknownKeys(fields, current.config)) config[key] = current.config[key];
    // Aussperr-Schutz: auth-local ohne Admin einschalten → zuerst den Admin anlegen, erst dann die Konfiguration speichern.
    let adminCreated = false;
    if (name === LOCAL_AUTH_PLUGIN && config["enabled"] === true && current.config["enabled"] !== true && lacksAdmin(plugin.authStatus)) {
      const login = text(form, "adminLogin").trim();
      const password = form.get("adminPassword");
      const confirm = form.get("adminPasswordConfirm");
      const problems: Record<string, string> = {};
      if (login === "") problems["adminLogin"] = await tr("actions.adminLoginRequired");
      if (typeof password !== "string" || Array.from(password).length < 12) problems["adminPassword"] = await tr("actions.adminPasswordShort");
      else if (password !== confirm) problems["adminPasswordConfirm"] = await tr("actions.adminPasswordMismatch");
      if (Object.keys(problems).length > 0) return { ok: false, error: await tr("actions.adminNeeded"), fieldErrors: problems };
      try {
        await api.createFirstAdmin(login, String(password));
        adminCreated = true;
      } catch (error) {
        const failed = await fail(error);
        return failed.ok ? failed : { ...failed, fieldErrors: { adminLogin: failed.error ?? "" } };
      }
    }
    const saved = await api.setPluginConfig(name, config);
    revalidatePath("/plugins");
    if (adminCreated) return { ok: true, message: await tr("actions.savedWithAdmin") };
    return { ok: true, message: saved.restartRequired ? await tr("actions.savedRestart") : await tr("actions.saved") };
  } catch (error) {
    return await fail(error);
  }
}

/** Fehlversuche seit dem letzten Erfolg: jede Falscheingabe wartet etwas länger (bis 5 s), das bremst Raten. */
let failedLogins = 0;

/** Anmeldung mit `QUINE_WEB_PASSWORD` (Entscheidung 0014, Punkt 2). */
export async function loginAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  // Mit auth-Plugin ist das Passwort abgeschaltet; ist unklar, ob eins aktiv ist, wird nichts angenommen (fail closed).
  const authState = await getAuthState();
  if (authState === "active") return { ok: false, error: await tr("actions.passwordLoginOff") };
  if (authState === "unknown") return { ok: false, error: await tr("actions.serverUnreachableLogin") };
  const password = process.env["QUINE_WEB_PASSWORD"] ?? "";
  if (password.trim() === "") return { ok: false, error: await tr("actions.loginNotConfigured") };
  if (!checkPassword(text(form, "password"), password)) {
    failedLogins += 1;
    await new Promise((resolve) => setTimeout(resolve, Math.min(5000, 400 * failedLogins)));
    return { ok: false, error: await tr("actions.wrongPassword") };
  }
  failedLogins = 0;
  const secure = (await headers()).get("x-forwarded-proto") === "https";
  (await cookies()).set(SESSION_COOKIE, createSessionToken(password), { httpOnly: true, sameSite: "strict", secure, path: "/", maxAge: Math.floor(SESSION_TTL_MS / 1000) });
  redirect(safeNext(text(form, "next")));
}

/** Schickt die Anmeldung als Weiterleitung zum Anbieter, mit Rückruf `/auth/callback/<provider>`. */
async function buildCallbackUrl(provider: string): Promise<{ url: string; secure: boolean }> {
  const h = await headers();
  const proto = h.get("x-forwarded-proto");
  const url = callbackUrl(provider, process.env, h.get("x-forwarded-host") ?? h.get("host"), proto);
  return { url, secure: isSecure(proto, url) };
}

const loginError = (message: string, next: string): string => `/login?error=${encodeURIComponent(message.slice(0, 300))}&next=${encodeURIComponent(next)}`;

/** Setzt das Sitzungs-Cookie (HttpOnly, SameSite=Lax; Secure bei HTTPS). Das Token verlässt den Server nur hierüber. */
async function setSessionCookie(session: { sessionToken: string; expiresAt: string }, secure: boolean): Promise<void> {
  (await cookies()).set(AUTH_COOKIE, session.sessionToken, authCookieOptions(session.expiresAt, secure));
}

/** Anbieter mit `kind: form`: die Felder gehen an `complete`, danach zurück zur ursprünglichen Seite. */
export async function formLoginAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const provider = text(form, "provider");
  const next = safeNext(text(form, "next"));
  const input: Record<string, string> = {};
  let mustChange = false;
  for (const [key, value] of form.entries()) {
    if (typeof value === "string" && !["provider", "next"].includes(key) && !key.startsWith("$ACTION")) input[key] = value;
  }
  try {
    const { url, secure } = await buildCallbackUrl(provider);
    const session = await api.completeLogin(provider, input, url, forwardedForOf(await headers()));
    await setSessionCookie(session, secure);
    mustChange = session.mustChange === true;
  } catch (error) {
    return await fail(error);
  }
  redirect(mustChange ? "/password" : next);
}

/** Abmelden: Sitzung beim Server beenden, Cookie löschen. Der Browser hat zuvor seinen WebSocket geschlossen (`useEvents().disconnect`). */
export async function logoutAction(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(AUTH_COOKIE)?.value;
  if (token) {
    try {
      await api.logout(token);
    } catch {
      // Der Server ist nicht erreichbar oder die Sitzung gilt schon nicht mehr: das Cookie wird trotzdem gelöscht.
    }
  }
  jar.delete(AUTH_COOKIE);
  jar.delete(SESSION_COOKIE);
  redirect("/login");
}

/** Rolle ändern oder sperren/entsperren (nur admin; der Server prüft und schützt den letzten Admin). */
export async function updateUserAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const id = text(form, "id");
  const patch: { role?: UserRoleName; disabled?: boolean } = {};
  const role = text(form, "role");
  if (role !== "") {
    if (role !== "viewer" && role !== "member" && role !== "admin") return { ok: false, error: await tr("actions.unknownRole") };
    patch.role = role;
  }
  const disabled = text(form, "disabled");
  if (disabled !== "") patch.disabled = disabled === "true";
  if (id === "" || Object.keys(patch).length === 0) return { ok: false, error: await tr("actions.nothingToChange") };
  try {
    await api.patchUser(id, patch);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath("/admin/users");
  return { ok: true, message: patch.disabled === true ? await tr("actions.userDisabled") : patch.disabled === false ? await tr("actions.userEnabled") : await tr("actions.roleChanged") };
}

/** Eigenes Passwort ändern (Entscheidung 0023); danach bleibt nur diese Sitzung, alle anderen sind beendet. */
export async function changePasswordAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const oldPassword = text(form, "oldPassword");
  const newPassword = text(form, "newPassword");
  if (oldPassword === "" || newPassword === "") return { ok: false, error: await tr("actions.needBothPasswords") };
  if (newPassword !== text(form, "confirmPassword")) return { ok: false, error: await tr("actions.passwordsDiffer") };
  try {
    await api.changePassword({ oldPassword, newPassword });
  } catch (error) {
    return await fail(error);
  }
  redirect("/");
}

/** Admin legt einen lokalen Benutzer an; das Einmalpasswort kommt einmal im Zustand der Aktion zurück. */
export async function createLocalUserAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const login = text(form, "login").trim();
  const displayName = text(form, "displayName").trim();
  const role = text(form, "role");
  if (login === "") return { ok: false, error: await tr("actions.needLogin") };
  if (role !== "viewer" && role !== "member" && role !== "admin") return { ok: false, error: await tr("actions.unknownRole") };
  let result;
  try {
    result = await api.createLocalUser({ login, ...(displayName === "" ? {} : { displayName }), role });
  } catch (error) {
    return await fail(error);
  }
  revalidatePath("/admin/users");
  return { ok: true, message: await tr("actions.userCreated"), oneTimePassword: result.oneTimePassword, oneTimeFor: login.toLowerCase() };
}

/** Admin setzt das Passwort eines lokalen Benutzers zurück; seine Sitzungen sind danach beendet. */
export async function resetPasswordAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const id = text(form, "id");
  if (id === "") return { ok: false, error: await tr("actions.userMissing") };
  let result;
  try {
    result = await api.resetUserPassword(id);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath("/admin/users");
  return { ok: true, message: await tr("actions.passwordReset"), oneTimePassword: result.oneTimePassword, oneTimeFor: text(form, "login") };
}

/** Löscht den Patch eines gescheiterten Laufs (Entscheidung 0019, Baustein A). */
export async function deletePatchAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const taskId = text(form, "taskId");
  try {
    await api.deleteRunPatch(text(form, "runId"));
  } catch (error) {
    return await fail(error);
  }
  revalidatePath(`/tasks/${taskId}`);
  return { ok: true, message: await tr("actions.patchDeleted") };
}

/**
 * Speichert die Felder eines Abschnitts der Einstellungen (Entscheidung 0019, Baustein B). Die Eingaben werden hier gegen das
 * Register des Servers geprüft (Zahl, Bereich, Einheit); der Server prüft sie noch einmal. Ein leeres Feld setzt den Wert in der UI zurück.
 */
export async function saveSettingsAction(prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  let registry: SettingDef[];
  try {
    registry = (await api.getSettings()).registry;
  } catch (error) {
    return await fail(error);
  }
  // „Zurücksetzen“ ist ein Knopf im selben Formular (Formulare lassen sich nicht verschachteln): `reset` nennt das Feld.
  const reset = text(form, "reset");
  if (reset !== "") {
    const target = new FormData();
    target.set("key", reset);
    return resetSettingAction(prev, target);
  }
  const { patch, errors } = patchFromForm(form, registry, (await getT()).t);
  if (Object.keys(errors).length > 0) return { ok: false, error: Object.values(errors).join(" "), fieldErrors: errors };
  if (Object.keys(patch).length === 0) return { ok: false, error: await tr("actions.nothingToSave") };
  try {
    await api.patchSettings(patch);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath("/settings");
  return { ok: true, message: await tr("actions.savedWorkers") };
}

/**
 * Kapazität („Gleichzeitige Jobs“) eines Workers speichern oder zurücksetzen (`PATCH /api/workers/:id/settings`). Felder: `workerId`,
 * `value` (1 bis 8; leer setzt zurück) und `reset` (Knopf „Zurücksetzen“). Der Server prüft nochmals und verlangt dieselbe Rolle wie `saveSettings`.
 */
export async function saveWorkerConcurrencyAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const workerId = text(form, "workerId");
  if (workerId === "") return { ok: false, error: await tr("actions.unknownSetting") };
  const { t } = await getT();
  const reset = text(form, "reset") !== "";
  const parsed = reset ? ({ ok: true, value: null } as const) : parseConcurrencyInput(text(form, "value"), t);
  if (!parsed.ok) return { ok: false, error: parsed.error, fieldErrors: { value: parsed.error } };
  try {
    await api.patchWorkerSettings(workerId, { "worker.concurrency": parsed.value });
  } catch (error) {
    return await fail(error);
  }
  revalidatePath("/workers");
  revalidatePath("/settings");
  return { ok: true, message: await tr(parsed.value === null ? "actions.resetDone" : "actions.savedWorkers") };
}

/** „Zurücksetzen“: nimmt den in der UI gesetzten Wert zurück; dann gilt wieder Umgebung/Datei bzw. der Standard. */
export async function resetSettingAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  try {
    const patch = resetPatch((await api.getSettings()).registry, text(form, "key"));
    if (!patch) return { ok: false, error: await tr("actions.unknownSetting") };
    await api.patchSettings(patch);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath("/settings");
  return { ok: true, message: await tr("actions.resetDone") };
}

/**
 * Speichert die Einstellungen eines Projekts (Entscheidung 0021, Baustein A): Registerwerte (Feldname = Schlüssel) und, im
 * Abschnitt „Allgemein“, die Projektfelder. `projectId` kommt als verstecktes Feld; `reset` setzt nur den genannten Wert zurück.
 */
export async function saveProjectSettingsAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId");
  if (projectId === "") return { ok: false, error: await tr("actions.projectMissing") };
  let registry: SettingDef[];
  try {
    registry = (await api.getSettings()).registry;
  } catch (error) {
    return await fail(error);
  }
  const reset = text(form, "reset");
  let body: Record<string, unknown>;
  if (reset !== "") {
    const patch = resetPatch(registry, reset, "project");
    if (!patch) return { ok: false, error: await tr("actions.unknownSetting") };
    body = patch;
  } else {
    const { patch, errors } = patchFromForm(form, registry, (await getT()).t, "project");
    if (Object.keys(errors).length > 0) return { ok: false, error: Object.values(errors).join(" "), fieldErrors: errors };
    body = form.has("name") ? { ...patch, ...updateProjectBody(form) } : patch;
    if (Object.keys(body).length === 0) return { ok: false, error: await tr("actions.nothingToSave") };
  }
  try {
    await api.patchProjectSettings(projectId, body);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath(`/projects/${projectId}`);
  revalidatePath("/projects");
  return { ok: true, message: reset !== "" ? await tr("actions.resetDone") : await tr("actions.savedWorkers") };
}

/**
 * Pausiert ein Projekt oder setzt es fort (`project.paused`, Feld `paused` = `true`/`false`). Es entsteht kein Kommentar in den
 * Tickets; die Wirkung (keine neuen Jobs) liegt allein im Server. Das Recht prüft der Server wie bei den Projekteinstellungen.
 */
export async function setProjectPausedAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId");
  if (projectId === "") return { ok: false, error: await tr("actions.projectMissing") };
  const paused = text(form, "paused") === "true";
  try {
    await api.patchProjectSettings(projectId, pausePatch(paused));
  } catch (error) {
    return await fail(error);
  }
  revalidatePath(`/projects/${projectId}`);
  revalidatePath("/projects");
  revalidatePath("/");
  return { ok: true, message: paused ? await tr("actions.projectPaused") : await tr("actions.projectResumed") };
}

/** „Netz jetzt prüfen“ (Selbsttest des Sandbox-Netzes): Der Worker führt ihn bei seiner nächsten Abfrage aus (bis 60 s). */
export async function requestNetCheckAction(): Promise<ActionState> {
  try {
    await api.requestNetCheck();
  } catch (error) {
    return await fail(error);
  }
  revalidatePath("/workers");
  return { ok: true, message: await tr("actions.netCheckRequested") };
}

/** Sprache wählen (Cookie, ein Jahr, ohne Sprachpräfix in der Adresse); die Seite wird danach neu gerendert, die Daten bleiben. */
export async function setLocaleAction(locale: string): Promise<void> {
  if (!isLocale(locale)) return;
  (await cookies()).set(LOCALE_COOKIE, locale, { sameSite: "lax", maxAge: 60 * 60 * 24 * 365, path: "/", httpOnly: false });
  revalidatePath("/", "layout");
}

/** Archiviert eine Aufgabe von Hand oder holt sie zurück (Feld `archived` = `true`/`false`); der Server nennt den Grund, wenn es nicht geht. */
export async function setTaskArchivedAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const taskId = text(form, "taskId");
  if (taskId === "") return { ok: false, error: await tr("actions.unknownAction") };
  const archived = text(form, "archived") === "true";
  try {
    await api.taskAction(taskId, archived ? "archive" : "unarchive");
  } catch (error) {
    return await fail(error);
  }
  revalidatePath(`/tasks/${taskId}`);
  revalidatePath("/tasks");
  revalidatePath("/");
  return { ok: true, message: archived ? await tr("actions.taskArchived") : await tr("actions.taskRestored") };
}

/** Sammelaktion: mehrere Aufgaben (Felder `ids`) archivieren oder zurückholen (Feld `mode` = `archive`/`unarchive`). Teilerfolg wird gemeldet. */
export async function bulkArchiveAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const ids = selectedIds(form);
  const mode = text(form, "mode") === "unarchive" ? "unarchive" : "archive";
  const { t } = await getT();
  if (ids.length === 0) return { ok: false, error: t("taskArchive.noneSelected") };
  let result: Awaited<ReturnType<typeof api.bulkArchive>>;
  try {
    result = await api.bulkArchive(mode, ids);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath("/tasks");
  revalidatePath("/projects/[id]", "page");
  revalidatePath("/");
  const summary = bulkSummary(result.results, mode, t);
  return summary.ok ? { ok: true, message: summary.text } : { ok: false, error: summary.text };
}

/**
 * Antworten auf Rückfragen (Entscheidung 0034): Felder `taskId` und `answer-<nummer>` je Frage (leere werden übergangen), optional
 * `answer-free` (freier Text). Recht und Inhalt prüft der Server (Rolle member, Status, Nummern, Länge).
 */
export async function answerQuestionsAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const taskId = text(form, "taskId");
  if (taskId === "") return { ok: false, error: await tr("actions.unknownAction") };
  const answers: { number: number | null; text: string }[] = [];
  for (const [key, value] of form.entries()) {
    const m = /^answer-(\d{1,3}|free)$/.exec(key);
    if (!m || typeof value !== "string" || value.trim() === "") continue;
    answers.push({ number: m[1] === "free" ? null : Number(m[1]), text: value });
  }
  if (answers.length === 0) return { ok: false, error: await tr("clarification.noAnswer") };
  try {
    await api.answerQuestions(taskId, answers);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath(`/tasks/${taskId}`);
  revalidatePath("/");
  return { ok: true, message: await tr("actions.answered") };
}

/** „Mit Annahmen weiter“ (`proceed`) oder „Abbrechen“ (`abort`) bei einer Rückfrage; der Server prüft Recht und Status. */
export async function clarificationAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const taskId = text(form, "taskId");
  const action = text(form, "action");
  if (taskId === "" || (action !== "proceed" && action !== "abort")) return { ok: false, error: await tr("actions.unknownAction") };
  try {
    await api.clarificationAction(taskId, action);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath(`/tasks/${taskId}`);
  revalidatePath("/");
  return { ok: true, message: await tr(action === "proceed" ? "actions.proceeded" : "actions.aborted") };
}

/**
 * Pausiert eine einzelne Aufgabe oder setzt sie fort (Feld `paused` = `true`/`false`). Der Status der Aufgabe ändert sich nicht;
 * das Recht prüft der Server wie bei Starten und Abbrechen (Rolle member).
 */
export async function setTaskPausedAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const taskId = text(form, "taskId");
  if (taskId === "") return { ok: false, error: await tr("actions.unknownAction") };
  const paused = text(form, "paused") === "true";
  try {
    await api.taskAction(taskId, paused ? "pause" : "resume");
  } catch (error) {
    return await fail(error);
  }
  revalidatePath(`/tasks/${taskId}`);
  revalidatePath("/");
  return { ok: true, message: paused ? await tr("actions.taskPaused") : await tr("actions.taskResumed") };
}
