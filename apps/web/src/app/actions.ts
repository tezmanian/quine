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
import { isProjectRoleName } from "@/lib/members";
import { MAX_EXTRA_REPOS } from "@/lib/repos";
import { pausePatch } from "@/lib/pause";
import { overrideFromForm } from "@/lib/run-override";
import { createProjectBody, updateProjectBody } from "@/lib/project-form";
import { patchFromForm, resetPatch } from "@/lib/settings-form";
import { suggestTargetId, targetBodyFromForm, testCodeKey, type NotificationTestResult } from "@/lib/notifications";
import { parseConcurrencyInput } from "@/lib/worker-concurrency";
import { ServerError, forwardedForOf } from "@/lib/server-client";
import { AUTH_COOKIE, NEXT_COOKIE, authCookieOptions, callbackUrl, isSecure, nextCookieOptions, packNext, safeNext } from "@/lib/auth";
import { getAuthState } from "@/lib/auth-mode";
import { SESSION_COOKIE, SESSION_TTL_MS, checkPassword, createSessionToken } from "@/lib/session";
import { LOCAL_AUTH_PLUGIN, lacksAdmin, AGENT_FIELDS, AGENT_ROLE_IDS, type AgentField, type AgentRoleId, type PluginCheckPart, type PluginCheckResult, type RepoCheckResult, type SettingDef, type UserRoleName } from "@/lib/types";
import { capabilitiesOf, entriesOf, entryFromForm, fieldVisibility, isSubagentRole, moveAgent, setEnabled, suggestId, validateAgentForm, valuesFromForm, visibleFields, type AgentFormValues } from "@/lib/agents";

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
  /** Ergebnis des Verbindungstests der Repos (Entscheidung 0039, Baustein C): je Repo Code und gekürzter, maskierter Text */
  repoChecks?: RepoCheckResult[];
  /** Ergebnis des Verbindungstests eines Plugins (Entscheidung 0041, Baustein E): nur Code, Teilprüfungen, Version und Benutzer */
  pluginCheck?: Pick<PluginCheckResult, "code" | "ok" | "user" | "version"> & { checks: PluginCheckPart[] };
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
  revalidatePath("/board");
  redirect(`/tasks/${id}`);
}

/** Alle Knöpfe der Aufgabenseite: abbrechen, erneut versuchen, starten, Plan freigeben/ablehnen, Änderungen anfordern. */
export async function taskControlAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const action = text(form, "action");
  const taskId = text(form, "taskId");
  const comment = text(form, "comment").trim();
  // Abweichung nur für den nächsten Lauf (Wiederholen, Nachbessern); leer = keine
  const { override, error: overrideError } = action === "retry" || action === "request-changes" ? overrideFromForm(form) : {};
  if (overrideError) return { ok: false, error: await tr(overrideError === "model" ? "actions.overrideModelInvalid" : "actions.overrideEffortInvalid") };
  try {
    switch (action) {
      case "cancel":
      case "retry":
      case "start":
        await api.taskAction(taskId, action, action === "cancel" && comment ? { reason: comment } : action === "retry" && override ? { override } : {});
        break;
      case "ignore-dependency":
        await api.ignoreDependency(taskId, text(form, "dependencyId"));
        break;
      case "approve":
        // Freigabe einer anderen Variante der Planer (Entscheidung 0036 C): `variantId` ist die Plan-ID der Variante
        await api.approvePlan(text(form, "planId"), { ...(comment ? { comment } : {}), ...(text(form, "variantId") === "" ? {} : { variantId: text(form, "variantId") }) });
        break;
      case "reject":
        if (comment === "") return { ok: false, error: await tr("actions.rejectNeedsComment") };
        await api.rejectPlan(text(form, "planId"), { comment });
        break;
      case "request-changes": {
        if (comment === "") return { ok: false, error: await tr("actions.changesNeedText") };
        const r = await api.requestChanges(taskId, comment, override);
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
  revalidatePath("/board");
  return { ok: true, message: await tr("actions.done") };
}

/** „Mergen“ im Reiter „Änderungen“: `heads` (JSON im Formular) sind die Köpfe, die die Person gesehen hat; der Server prüft alles noch einmal. */
export async function mergeTaskAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const taskId = text(form, "taskId");
  let heads: Record<string, string> = {};
  try {
    const parsed: unknown = JSON.parse(text(form, "heads") || "{}");
    if (parsed !== null && typeof parsed === "object") heads = Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    // ohne Köpfe: der Server prüft trotzdem
  }
  try {
    const r = await api.mergeTask(taskId, heads);
    revalidatePath(`/tasks/${taskId}`);
    revalidatePath("/board");
    return { ok: true, message: await tr("changes.merged", { count: r.merged.length }) };
  } catch (error) {
    return await fail(error);
  }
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
    revalidatePath(`/plugins/${name}`);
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
    if (role !== "viewer" && role !== "member" && role !== "maintainer" && role !== "admin") return { ok: false, error: await tr("actions.unknownRole") };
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

/**
 * Projektrolle eines Benutzers setzen (Entscheidung 0038, Baustein B). Ohne `role` (Auswahl „Standard“) wird der Eintrag entfernt, es gilt
 * wieder die globale Rolle. Die Obergrenze und den Schutz der Admins prüft der Server (403 `role_too_high`, 409 `admin_has_all_rights`).
 */
export async function setMemberRoleAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId");
  const userId = text(form, "userId");
  const role = text(form, "role");
  if (projectId === "") return { ok: false, error: await tr("actions.projectMissing") };
  if (userId === "" || (role !== "" && !isProjectRoleName(role))) return { ok: false, error: await tr("members.actions.invalid") };
  try {
    if (role === "") await api.removeProjectMember(projectId, userId);
    else await api.setProjectMemberRole(projectId, userId, role as Parameters<typeof api.setProjectMemberRole>[2]);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath(`/projects/${projectId}`);
  return { ok: true, message: await tr(role === "" ? "members.actions.removed" : "members.actions.saved") };
}

/** Projektrolle entfernen: Es gilt wieder die globale Rolle. */
export async function removeMemberAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId");
  const userId = text(form, "userId");
  if (projectId === "") return { ok: false, error: await tr("actions.projectMissing") };
  if (userId === "") return { ok: false, error: await tr("members.actions.invalid") };
  try {
    await api.removeProjectMember(projectId, userId);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath(`/projects/${projectId}`);
  return { ok: true, message: await tr("members.actions.removed") };
}

/** Hinweis zur Übernahme member → maintainer quittieren (nur admin; der Server prüft). */
export async function ackRoleMigrationAction(): Promise<ActionState> {
  try {
    await api.ackRoleMigration();
  } catch (error) {
    return await fail(error);
  }
  revalidatePath("/", "layout");
  return { ok: true, message: await tr("members.migration.acked") };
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
  if (role !== "viewer" && role !== "member" && role !== "maintainer" && role !== "admin") return { ok: false, error: await tr("actions.unknownRole") };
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

/** Vorschau der Branch-Vorlage für das Feld `scm.branchTemplate`; Fehler (z. B. API nicht erreichbar) werden zu einem Hinweis */
export async function previewBranchAction(projectId: string, template: string): Promise<api.BranchPreview> {
  try {
    return await api.previewBranchTemplate(projectId, template);
  } catch {
    return { ok: false, error: await tr("settings.branchPreview.unavailable") };
  }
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
  revalidatePath("/board");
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
  revalidatePath("/board");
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
  revalidatePath("/board");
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
  revalidatePath("/board");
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
  revalidatePath("/board");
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
  revalidatePath("/board");
  return { ok: true, message: paused ? await tr("actions.taskPaused") : await tr("actions.taskResumed") };
}

/* ---- Agenten (Entscheidung 0036, Baustein B) ---- */

/** Hinweis auf vom Server ignorierte Felder (Plugin kann sie nicht), sonst leer */
async function ignoredNote(ignored: { agentId: string; field: string; reason: string }[] | undefined): Promise<string> {
  if (!ignored || ignored.length === 0) return "";
  const fields = ignored.map((i) => `${i.agentId}: ${i.field} (${i.reason})`).join("; ");
  return ` ${await tr("agents.actions.ignored", { fields })}`;
}

const agentsPath = (projectId: string): string => `/projects/${projectId}`;

/** Fehler einer Agenten-Aktion; bei gleichzeitiger Änderung (409 `agents_changed`) eigener Text, und die Seite lädt den neuen Stand samt Version */
async function agentFail(error: unknown, paths: string[]): Promise<ActionState> {
  if (error instanceof ServerError && error.status === 409 && error.code === "agents_changed") {
    for (const p of paths) revalidatePath(p);
    return { ok: false, error: await tr("agents.actions.changed") };
  }
  return await fail(error);
}
/** Feldzugriff für `valuesFromForm`; die Zuordnung der MCP-Server kommt als Mehrfachauswahl (kommagetrennt, leer = keine) */
const agentFormGetter = (form: FormData) => (k: string): string | null => (k === "mcpServers" ? form.getAll(k).filter((v): v is string => typeof v === "string").join(",") : form.has(k) ? text(form, k) : null);
/** Version, mit der das Formular angezeigt wurde (verstecktes Feld `version`); leer = ohne Prüfung */
const formVersion = (form: FormData): string | undefined => text(form, "version").trim() || undefined;

/**
 * Speichert einen Agenten des Projekts (Feld `agentId`, `new` für einen neuen). Es gehen nur Felder zum Server, die vom Standard
 * der Rolle abweichen (gleich dem Standard = Überschreibung entfällt); vom Plugin nicht unterstützte Felder fallen weg.
 */
export async function saveAgentAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId");
  if (projectId === "") return { ok: false, error: await tr("actions.projectMissing") };
  const { t } = await getT();
  const isNew = text(form, "agentId") === "new";
  let createdId: string | undefined;
  try {
    const [view, plugins] = await Promise.all([api.getProjectAgents(projectId), api.listPlugins().catch(() => [])]);
    const role = (isNew ? text(form, "role") : view.agents.find((a) => a.id === text(form, "agentId"))?.role) as AgentRoleId | undefined;
    if (!role || !(AGENT_ROLE_IDS as readonly string[]).includes(role)) return { ok: false, error: await tr("agents.actions.unknownAgent") };
    const current = isNew ? undefined : view.agents.find((a) => a.id === text(form, "agentId"));
    const values = valuesFromForm(agentFormGetter(form));
    const id = isNew ? text(form, "id").trim() || suggestId(values.name ?? role, role, view.agents.map((a) => a.id)) : (current?.id ?? "");
    const merged = { ...(current ?? {}), ...values } as AgentFormValues;
    // Die Rollenprüfung für Subagents gilt nur, wenn das Feld im Formular stand; ein gespeicherter Wert allein blockiert das Speichern nicht.
    if (values.subagents === undefined) delete merged.subagents;
    const others = view.agents.filter((a) => a.role === role && a.id !== id && a.enabled).length;
    const errors = validateAgentForm(merged, { role, ...(isNew ? { id, takenIds: view.agents.map((a) => a.id) } : {}), otherActive: others });
    if (Object.keys(errors).length > 0) {
      const fieldErrors = Object.fromEntries(Object.entries(errors).map(([f, code]) => [f, t(`agents.error.${code}`)]));
      return { ok: false, error: Object.values(fieldErrors).join(" "), fieldErrors };
    }
    const plugin = values.plugin ?? current?.plugin ?? view.defaults[role].plugin;
    const caps = capabilitiesOf(plugins, plugin);
    const vis = fieldVisibility(caps, role);
    // Unbekannte Fähigkeiten (Plugin-Liste fehlt oder Plugin nicht gefunden) blenden Subagents nur aus; die gespeicherte Überschreibung bleibt.
    // Verworfen wird nur bei `capabilities.subagents === false` oder unerlaubter Rolle.
    const subagentsUnknown = caps === undefined && isSubagentRole(role);
    const hidden = AGENT_FIELDS.filter((f) => !visibleFields(vis).includes(f) && !(subagentsUnknown && (f === "subagents" || f === "maxSubagents")));
    const entry = entryFromForm({ id, role, defaults: view.defaults[role], values, ...(current ? { current } : {}), unsupported: hidden });
    const result = isNew ? await api.addProjectAgent(projectId, { agent: entry }) : await api.putProjectAgents(projectId, entriesOf(view.agents).map((e) => (e.id === id ? entry : e)), formVersion(form));
    if (isNew) createdId = id;
    revalidatePath(agentsPath(projectId));
    if (!createdId) return { ok: true, message: `${await tr("agents.actions.saved")}${await ignoredNote(result.ignored)}` };
  } catch (error) {
    return await agentFail(error, [agentsPath(projectId)]);
  }
  redirect(`/projects/${encodeURIComponent(projectId)}?tab=agents&agent=${encodeURIComponent(createdId)}`);
}

/** „Zurück auf Standard“ für ein Feld (Felder `agentId`, `field`; `all` = alle Felder des Agenten) */
export async function resetAgentFieldAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId");
  const agentId = text(form, "agentId");
  const field = text(form, "field");
  if (projectId === "" || agentId === "") return { ok: false, error: await tr("agents.actions.unknownAgent") };
  try {
    const fields = field === "all" ? [...AGENT_FIELDS] : (AGENT_FIELDS as readonly string[]).includes(field) ? [field as AgentField] : [];
    if (fields.length === 0) return { ok: false, error: await tr("actions.unknownSetting") };
    await api.resetProjectAgent(projectId, agentId, fields);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath(agentsPath(projectId));
  return { ok: true, message: await tr("actions.resetDone") };
}

export async function deleteAgentAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId");
  const agentId = text(form, "agentId");
  if (projectId === "" || agentId === "") return { ok: false, error: await tr("agents.actions.unknownAgent") };
  try {
    await api.deleteProjectAgent(projectId, agentId);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath(agentsPath(projectId));
  return { ok: true, message: await tr("agents.actions.deleted") };
}

/** Reihenfolge (`direction` = up/down) oder an/aus (`enabled` = true/false) ändern; geschrieben wird die Gesamtliste */
export async function arrangeAgentAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId");
  const agentId = text(form, "agentId");
  if (projectId === "" || agentId === "") return { ok: false, error: await tr("agents.actions.unknownAgent") };
  try {
    const view = await api.getProjectAgents(projectId);
    const direction = text(form, "direction");
    const next = direction === "up" || direction === "down" ? moveAgent(view.agents, agentId, direction) : setEnabled(view.agents, agentId, text(form, "enabled") === "true", view.defaults);
    if (!next) return { ok: false, error: await tr("agents.actions.cannotMove") };
    await api.putProjectAgents(projectId, next, formVersion(form));
  } catch (error) {
    return await agentFail(error, [agentsPath(projectId)]);
  }
  revalidatePath(agentsPath(projectId));
  return { ok: true, message: await tr("agents.actions.saved") };
}

/** Legt eine unabhängige Kopie eines Agenten aus einem anderen Projekt an (Feld `source` = `<projekt>/<agent>`) */
export async function copyAgentAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId");
  // Auswahl „Projekt/Agent“: Agent-Kennungen enthalten kein „/“, geteilt wird am letzten
  const source = text(form, "source");
  const cut = source.lastIndexOf("/");
  const sourceProjectId = cut > 0 ? source.slice(0, cut) : "";
  const sourceAgentId = cut > 0 ? source.slice(cut + 1) : "";
  if (projectId === "" || sourceProjectId === "" || sourceAgentId === "") return { ok: false, error: await tr("agents.actions.unknownAgent") };
  try {
    const result = await api.addProjectAgent(projectId, { copyFrom: { projectId: sourceProjectId, agentId: sourceAgentId } });
    revalidatePath(agentsPath(projectId));
    return { ok: true, message: `${await tr("agents.actions.copied")}${await ignoredNote(result.ignored)}` };
  } catch (error) {
    return await fail(error);
  }
}

/** Standards einer Rolle speichern (Felder wie im Formular, keine Vererbung); `role` bestimmt die Rolle */
export async function saveAgentDefaultsAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const role = text(form, "role") as AgentRoleId;
  if (!(AGENT_ROLE_IDS as readonly string[]).includes(role)) return { ok: false, error: await tr("agents.actions.unknownAgent") };
  const { t } = await getT();
  const values = valuesFromForm((k) => (form.has(k) ? text(form, k) : null));
  const errors = validateAgentForm({ ...values, enabled: false }, { role, otherActive: 0 });
  if (Object.keys(errors).length > 0) {
    const fieldErrors = Object.fromEntries(Object.entries(errors).map(([f, code]) => [f, t(`agents.error.${code}`)]));
    return { ok: false, error: Object.values(fieldErrors).join(" "), fieldErrors };
  }
  try {
    const result = await api.putAgentDefaults({ [role]: values }, formVersion(form));
    revalidatePath("/admin/agents");
    revalidatePath("/projects/[id]", "page");
    return { ok: true, message: `${await tr("agents.actions.defaultsSaved")}${await ignoredNote(result.ignored)}` };
  } catch (error) {
    return await agentFail(error, ["/admin/agents"]);
  }
}

/* ---- Skill-Sammlung (Entscheidung 0036, Baustein D) ---- */

const skillsPath = "/admin/skills";

/** Ergebnis einer Skill-Aktion; die Vorschau eines Updates steht nur im Zustand der Aktion */
export interface SkillActionState extends ActionState {
  preview?: import("@/lib/skills").SkillPreview;
  name?: string;
}

/** Lädt ein Zip hoch. Der Server prüft den Inhalt; hier nur Endung und Größe, damit nichts Unsinniges den Server erreicht. */
export async function uploadSkillAction(_prev: SkillActionState | undefined, form: FormData): Promise<SkillActionState> {
  const { uploadProblem } = await import("@/lib/skills");
  const file = form.get("file");
  const f = file instanceof File ? file : undefined;
  const problem = uploadProblem(f);
  if (problem !== undefined || f === undefined) return { ok: false, error: await tr(`skills.error.upload.${problem ?? "missing"}`) };
  try {
    const stream = (typeof f.stream === "function" ? f.stream() : new Response(f).body) as ReadableStream<Uint8Array>;
    const r = await api.uploadSkill(stream);
    revalidatePath(skillsPath);
    return { ok: true, name: r.name, message: await tr(r.created ? (r.scripts ? "skills.actions.addedScripts" : "skills.actions.added") : "skills.actions.unchanged", { name: r.name }) };
  } catch (error) {
    return await fail(error);
  }
}

export async function addSkillGitAction(_prev: SkillActionState | undefined, form: FormData): Promise<SkillActionState> {
  const { gitFormProblem } = await import("@/lib/skills");
  const input = { url: text(form, "url").trim(), ref: text(form, "ref").trim(), subdir: text(form, "subdir").trim() };
  const problem = gitFormProblem(input);
  if (problem !== undefined) return { ok: false, error: await tr(`skills.error.git.${problem}`), fieldErrors: { [problem]: await tr(`skills.error.git.${problem}`) } };
  try {
    const r = await api.addSkillFromGit({ url: input.url, ...(input.ref === "" ? {} : { ref: input.ref }), ...(input.subdir === "" ? {} : { subdir: input.subdir }) });
    revalidatePath(skillsPath);
    return { ok: true, name: r.name, message: await tr(r.created ? (r.scripts ? "skills.actions.addedScripts" : "skills.actions.added") : "skills.actions.unchanged", { name: r.name }) };
  } catch (error) {
    return await fail(error);
  }
}

/** Schritt 1 des Updates: holt den neuen Stand und zeigt den Unterschied; ändert nichts */
export async function previewSkillUpdateAction(_prev: SkillActionState | undefined, form: FormData): Promise<SkillActionState> {
  const name = text(form, "name");
  try {
    const preview = await api.previewSkillUpdate(name);
    return { ok: true, name, preview };
  } catch (error) {
    return await fail(error);
  }
}

/** Schritt 2: übernimmt den in der Vorschau gezeigten Commit; nur mit Token und ausdrücklicher Bestätigung */
export async function applySkillUpdateAction(_prev: SkillActionState | undefined, form: FormData): Promise<SkillActionState> {
  const name = text(form, "name");
  if (text(form, "confirm") !== "yes") return { ok: false, error: await tr("skills.error.confirm") };
  if (text(form, "scripts") === "required" && text(form, "confirmScripts") !== "yes") return { ok: false, error: await tr("skills.error.confirmScripts") };
  try {
    const r = await api.applySkillUpdate(name, { token: text(form, "token"), commit: text(form, "commit") });
    revalidatePath(skillsPath);
    revalidatePath(`${skillsPath}/${name}`);
    return { ok: true, name, message: await tr("skills.actions.updated", { name, commit: r.commit.slice(0, 8) }) };
  } catch (error) {
    return await fail(error);
  }
}

export async function deleteSkillAction(_prev: SkillActionState | undefined, form: FormData): Promise<SkillActionState> {
  const name = text(form, "name");
  const stand = text(form, "stand");
  try {
    if (stand === "") await api.deleteSkill(name);
    else await api.deleteSkillStand(name, stand);
    revalidatePath(skillsPath);
    revalidatePath(`${skillsPath}/${name}`);
  } catch (error) {
    return await fail(error);
  }
  if (stand === "") redirect(skillsPath);
  return { ok: true, message: await tr("skills.actions.standDeleted") };
}

/** „Alle Jobs pausieren“ (nur Admin): keine neuen Jobs, laufende laufen fertig. */
export async function pauseSystemAction(): Promise<ActionState> {
  try {
    await api.pauseSystem();
  } catch (error) {
    return await fail(error);
  }
  revalidatePath("/", "layout");
  return { ok: true, message: await tr("actions.systemPaused") };
}

/** Globale Pause aufheben (nur Admin). */
export async function resumeSystemAction(): Promise<ActionState> {
  try {
    await api.resumeSystem();
  } catch (error) {
    return await fail(error);
  }
  revalidatePath("/", "layout");
  return { ok: true, message: await tr("actions.systemResumed") };
}

/* ---- Externe MCP-Server und Geheimnisse (Entscheidung 0037, Baustein B) ---- */

const secretsPath = "/admin/secrets";

/**
 * Ergebnis einer MCP-Aktion. Geheimniswerte stehen nie darin: weder Eingabe noch Antwort des Servers werden hier zurückgegeben.
 * `problems`: Probleme, die der Server zu einem abgelehnten Server meldet (ohne Werte), unverändert angezeigt.
 */
export interface McpActionState extends ActionState {
  problems?: string[];
  fieldProblems?: Record<string, string[]>;
  missingSecrets?: string[];
  serverId?: string;
  test?: import("@/lib/types").McpTestView;
}

/** Fehler der MCP-Aktionen: Konflikte, fehlender Schlüssel und Probleme des Servers verständlich; Rest wie `fail` */
async function mcpFail(error: unknown): Promise<McpActionState> {
  if (error instanceof ServerError) {
    const listed = (): string => error.message.split(": ").slice(1).join(": ");
    if (error.status === 409 && error.code === "secret_in_use") return { ok: false, error: await tr("mcp.error.secretInUse", { servers: listed() }) };
    if (error.status === 409 && error.code === "mcp_conflict") return { ok: false, error: await tr("mcp.error.assigned", { agents: listed() }) };
    if (error.status === 503 && error.code === "secrets_unavailable") return { ok: false, error: await tr("mcp.error.secretsUnavailable") };
    if (error.code === "mcp_invalid" || error.code === "mcp_limit") {
      const { problemsOf, mapServerProblems } = await import("@/lib/mcp");
      const problems = problemsOf(error.details);
      const { byField, other } = mapServerProblems(problems);
      return { ok: false, error: await tr(error.code === "mcp_limit" ? "mcp.error.limitReached" : "mcp.error.invalid"), problems: [...other, ...Object.values(byField).flat()], fieldProblems: byField };
    }
  }
  return await fail(error);
}

/** Legt einen Server des Projekts an oder ändert ihn (Felder wie im Formular; `isNew` = `yes`) */
export async function saveMcpServerAction(_prev: McpActionState | undefined, form: FormData): Promise<McpActionState> {
  const { buildServer, inputFromForm } = await import("@/lib/mcp");
  const projectId = text(form, "projectId");
  if (projectId === "") return { ok: false, error: await tr("actions.projectMissing") };
  const input = inputFromForm((k) => (form.has(k) ? text(form, k) : null));
  try {
    const isNew = text(form, "isNew") === "yes";
    const existing = await api.listMcpServers(projectId).then((v) => v.servers.map((s) => s.id));
    const { server, problems } = buildServer(input, { isNew, existingIds: existing });
    if (problems.length > 0) {
      const fieldProblems: Record<string, string[]> = {};
      for (const p of problems) (fieldProblems[p.field] ??= []).push(await tr(`mcp.error.${p.code}`, p.params));
      return { ok: false, error: await tr("mcp.error.invalid"), problems: Object.values(fieldProblems).flat(), fieldProblems };
    }
    await api.putMcpServer(projectId, server as Record<string, unknown> & { id: string });
    revalidatePath(agentsPath(projectId));
    return { ok: true, serverId: input.id, message: await tr("mcp.actions.saved", { name: input.name }) };
  } catch (error) {
    return await mcpFail(error);
  }
}

export async function deleteMcpServerAction(_prev: McpActionState | undefined, form: FormData): Promise<McpActionState> {
  const projectId = text(form, "projectId");
  const serverId = text(form, "serverId");
  if (projectId === "" || serverId === "") return { ok: false, error: await tr("mcp.error.unknownServer") };
  try {
    await api.deleteMcpServer(projectId, serverId);
  } catch (error) {
    return await mcpFail(error);
  }
  revalidatePath(agentsPath(projectId));
  return { ok: true, message: await tr("mcp.actions.deleted") };
}

/** Übernimmt eine globale Vorlage in das Projekt; die Antwort nennt Geheimnisse, die noch fehlen */
export async function adoptMcpTemplateAction(_prev: McpActionState | undefined, form: FormData): Promise<McpActionState> {
  const projectId = text(form, "projectId");
  const templateId = text(form, "templateId");
  const id = text(form, "id").trim();
  if (projectId === "" || templateId === "") return { ok: false, error: await tr("mcp.error.unknownTemplate") };
  try {
    const out = await api.adoptMcpTemplate(projectId, { templateId, ...(id === "" ? {} : { id }) });
    revalidatePath(agentsPath(projectId));
    const missing = out.missingSecrets;
    return { ok: true, serverId: out.server.id, missingSecrets: missing, message: await tr(missing.length > 0 ? "mcp.actions.adoptedMissing" : "mcp.actions.adopted", { name: out.server.name, secrets: missing.join(", ") }) };
  } catch (error) {
    return await mcpFail(error);
  }
}

/** Legt eine globale Vorlage an oder ändert sie (gleiche Felder und Vorabprüfung wie beim Server; nur Verweise `secret:<name>`, nie Werte) */
export async function saveMcpTemplateAction(_prev: McpActionState | undefined, form: FormData): Promise<McpActionState> {
  const { buildServer, inputFromForm } = await import("@/lib/mcp");
  const input = inputFromForm((k) => (form.has(k) ? text(form, k) : null));
  try {
    const isNew = text(form, "isNew") === "yes";
    const existing = await api.listMcpTemplates().then((v) => v.templates.map((s) => s.id));
    // Die Höchstzahl je Projekt gilt nicht für Vorlagen
    const { server, problems: all } = buildServer(input, { isNew, existingIds: existing });
    const problems = all.filter((p) => p.code !== "limit");
    if (problems.length > 0) {
      const fieldProblems: Record<string, string[]> = {};
      for (const p of problems) (fieldProblems[p.field] ??= []).push(await tr(`mcp.error.${p.code}`, p.params));
      return { ok: false, error: await tr("mcp.error.invalid"), problems: Object.values(fieldProblems).flat(), fieldProblems };
    }
    await api.putMcpTemplate(server as Record<string, unknown> & { id: string });
    revalidatePath(secretsPath);
    revalidatePath("/projects/[id]", "page");
    return { ok: true, serverId: input.id, message: await tr("mcp.templates.saved", { name: input.name }) };
  } catch (error) {
    return await mcpFail(error);
  }
}

/** Löscht eine globale Vorlage (nur mit `confirm=yes`); Server, die sie schon übernommen haben, bleiben unverändert */
export async function deleteMcpTemplateAction(_prev: McpActionState | undefined, form: FormData): Promise<McpActionState> {
  const id = text(form, "templateId");
  if (id === "") return { ok: false, error: await tr("mcp.error.unknownTemplate") };
  if (text(form, "confirm") !== "yes") return { ok: false, error: await tr("mcp.templates.confirm") };
  try {
    await api.deleteMcpTemplate(id);
  } catch (error) {
    return await mcpFail(error);
  }
  revalidatePath(secretsPath);
  revalidatePath("/projects/[id]", "page");
  return { ok: true, message: await tr("mcp.templates.deleted") };
}

/**
 * Testaufruf: `step` = `request` fordert ihn an (und fragt danach einmal ab), `poll` fragt nur das Ergebnis ab. Die Oberfläche
 * fragt mit Zeitgrenze nach (`lib/mcp.ts`); das Ergebnis liegt nur im Speicher des Servers.
 */
export async function testMcpServerAction(_prev: McpActionState | undefined, form: FormData): Promise<McpActionState> {
  const projectId = text(form, "projectId");
  const serverId = text(form, "serverId");
  if (projectId === "" || serverId === "") return { ok: false, error: await tr("mcp.error.unknownServer") };
  try {
    if (text(form, "step") === "request") await api.requestMcpTest(projectId, serverId);
    const test = await api.getMcpTest(projectId, serverId);
    return { ok: true, serverId, test };
  } catch (error) {
    return await mcpFail(error);
  }
}

/** Setzt oder ersetzt ein Geheimnis (Felder `scope`, `name`, `value`). Der Wert geht nur zum Server und nie in den Zustand der Aktion. */
export async function setSecretAction(_prev: McpActionState | undefined, form: FormData): Promise<McpActionState> {
  const { secretProblem } = await import("@/lib/mcp");
  const scope = text(form, "scope").trim();
  const name = text(form, "name").trim();
  const problem = secretProblem(scope, name, text(form, "value"));
  if (problem !== undefined) {
    const message = await tr(`mcp.secrets.error.${problem}`);
    return { ok: false, error: message, fieldErrors: { [problem]: message } };
  }
  try {
    await api.putSecret(scope, name, text(form, "value"));
  } catch (error) {
    return await mcpFail(error);
  }
  revalidatePath(secretsPath);
  return { ok: true, message: await tr("mcp.secrets.saved", { name }) };
}

export async function deleteSecretAction(_prev: McpActionState | undefined, form: FormData): Promise<McpActionState> {
  const scope = text(form, "scope").trim();
  const name = text(form, "name").trim();
  if (scope === "" || name === "") return { ok: false, error: await tr("mcp.secrets.error.name") };
  if (text(form, "confirm") !== "yes") return { ok: false, error: await tr("mcp.secrets.error.confirm") };
  try {
    await api.deleteSecret(scope, name);
  } catch (error) {
    return await mcpFail(error);
  }
  revalidatePath(secretsPath);
  return { ok: true, message: await tr("mcp.secrets.deleted", { name }) };
}

// ---- Zugangsdaten der Agenten (Entscheidung 0048, Baustein C) ----------------------------------------------------------------

/**
 * Ergebnis der Aktionen für Zugangsdaten der Agenten. Der Wert steht nie darin: weder die Eingabe noch eine Antwort des Servers wird
 * zurückgegeben; Fehler sind übersetzte Texte ohne Serverdetails. `test`: nur Erfolg/Fehler und die Art der Prüfung.
 */
export interface AgentSecretActionState extends ActionState {
  name?: string;
  test?: { ok: boolean; mode: "format" | "env" | "none" };
}

const agentSecretPaths = (projectId: string): string[] => (projectId === "" ? ["/admin/agents"] : [`/projects/${projectId}`]);

async function agentSecretFail(error: unknown): Promise<AgentSecretActionState> {
  if (error instanceof ServerError) {
    const known: Record<string, string> = { secrets_unavailable: "unavailable", agent_secret_invalid: "invalid", agent_secret_unknown: "unknown" };
    const code = known[error.code];
    if (code !== undefined && (error.status === 503 || error.status === 400 || error.status === 404)) return { ok: false, error: await tr(`agentSecrets.error.${code}`) };
    if (error.status === 403) return { ok: false, error: await tr("agentSecrets.error.forbidden") };
    return { ok: false, error: await tr("agentSecrets.error.failed") };
  }
  if (isRedirect(error)) throw error;
  return { ok: false, error: await tr("actions.unexpected") };
}

/** Setzt oder ersetzt eine Zugangsangabe (Felder `name`, `value`, optional `projectId`). Der Wert geht nur zum Server. */
export async function setAgentSecretAction(_prev: AgentSecretActionState | undefined, form: FormData): Promise<AgentSecretActionState> {
  const { formProblem } = await import("@/lib/agent-secrets");
  const name = text(form, "name").trim();
  const projectId = text(form, "projectId");
  const problem = formProblem(name, text(form, "value"));
  if (problem !== undefined) return { ok: false, error: await tr(`agentSecrets.error.${problem}`) };
  try {
    await api.putAgentSecret(name, text(form, "value"), projectId === "" ? undefined : projectId);
  } catch (error) {
    return await agentSecretFail(error);
  }
  for (const path of agentSecretPaths(projectId)) revalidatePath(path);
  return { ok: true, name, message: await tr("agentSecrets.saved", { name }) };
}

/** Löscht den Wert im Tresor (Felder `name`, `confirm`=yes, optional `projectId`); danach gilt die nächste Quelle, zuletzt `.env` */
export async function deleteAgentSecretAction(_prev: AgentSecretActionState | undefined, form: FormData): Promise<AgentSecretActionState> {
  const name = text(form, "name").trim();
  const projectId = text(form, "projectId");
  if (name === "") return { ok: false, error: await tr("agentSecrets.error.name") };
  if (text(form, "confirm") !== "yes") return { ok: false, error: await tr("agentSecrets.error.confirm") };
  try {
    await api.deleteAgentSecret(name, projectId === "" ? undefined : projectId);
  } catch (error) {
    return await agentSecretFail(error);
  }
  for (const path of agentSecretPaths(projectId)) revalidatePath(path);
  return { ok: true, name, message: await tr("agentSecrets.deleted", { name }) };
}

/** „Anmeldung testen“: nur Form, kein Anbieteraufruf. Zurück kommen nur Erfolg/Fehler und die Art der Prüfung. */
export async function testAgentSecretAction(_prev: AgentSecretActionState | undefined, form: FormData): Promise<AgentSecretActionState> {
  const name = text(form, "name").trim();
  const projectId = text(form, "projectId");
  if (name === "") return { ok: false, error: await tr("agentSecrets.error.name") };
  try {
    const result = await api.testAgentSecret(name, projectId === "" ? undefined : projectId);
    return { ok: true, name, test: { ok: result.ok === true, mode: result.mode === "env" || result.mode === "none" ? result.mode : "format" } };
  } catch (error) {
    return await agentSecretFail(error);
  }
}


// ---- Automatisierungen (Entscheidung 0047, Baustein C) -----------------------------------------------------------------------

const automationsPagePath = (projectId: string): string => `/projects/${projectId}`;

/** Fehler der Automatisierungs-Aktionen: übersetzte Texte ohne Serverdetails (Befehl und Ausgabe sind fremder Text) */
async function automationFail(error: unknown): Promise<ActionState> {
  if (error instanceof ServerError) {
    const { errorKey } = await import("@/lib/automations");
    return { ok: false, error: await tr(`automations.error.${errorKey(error.status, error.code)}`) };
  }
  if (isRedirect(error)) throw error;
  return { ok: false, error: await tr("actions.unexpected") };
}

/** Legt an (`automationId` leer) oder ändert (Felder `projectId`, `automationId`, `name`, `trigger`, `command`, `format`, `timeoutMinutes`). Ein neuer Eintrag ist aus. */
export async function saveAutomationAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const { inputFromForm } = await import("@/lib/automations");
  const projectId = text(form, "projectId").trim();
  const automationId = text(form, "automationId").trim();
  if (projectId === "") return { ok: false, error: await tr("automations.error.invalid") };
  const parsed = inputFromForm((k) => text(form, k));
  if (parsed.problem !== undefined) return { ok: false, error: await tr(`automations.error.${parsed.problem}`) };
  const { type: _type, ...rest } = parsed.body;
  try {
    if (automationId === "") await api.createAutomation(projectId, parsed.body);
    else await api.updateAutomation(projectId, automationId, { ...rest, timeoutMinutes: parsed.body.timeoutMinutes });
  } catch (error) {
    return await automationFail(error);
  }
  revalidatePath(automationsPagePath(projectId));
  return { ok: true, message: await tr(automationId === "" ? "automations.created" : "automations.saved", { name: parsed.body.name }) };
}

/** Ein- oder ausschalten (Felder `projectId`, `automationId`, `enabled` = `yes` oder `no`) */
export async function toggleAutomationAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId").trim();
  const automationId = text(form, "automationId").trim();
  const enabled = text(form, "enabled");
  if (projectId === "" || automationId === "" || (enabled !== "yes" && enabled !== "no")) return { ok: false, error: await tr("automations.error.invalid") };
  try {
    await api.updateAutomation(projectId, automationId, { enabled: enabled === "yes" });
  } catch (error) {
    return await automationFail(error);
  }
  revalidatePath(automationsPagePath(projectId));
  return { ok: true, message: await tr(enabled === "yes" ? "automations.switchedOn" : "automations.switchedOff") };
}

/** Löscht (Felder `projectId`, `automationId`, `confirm` = `yes`); ohne Bestätigung geht nichts zum Server */
export async function deleteAutomationAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId").trim();
  const automationId = text(form, "automationId").trim();
  if (projectId === "" || automationId === "") return { ok: false, error: await tr("automations.error.invalid") };
  if (text(form, "confirm") !== "yes") return { ok: false, error: await tr("automations.error.confirm") };
  try {
    await api.deleteAutomation(projectId, automationId);
  } catch (error) {
    return await automationFail(error);
  }
  revalidatePath(automationsPagePath(projectId));
  return { ok: true, message: await tr("automations.deleted") };
}

/** „Jetzt ausführen“ (Felder `projectId`, `automationId`): der Server merkt den Wunsch, der Lauf folgt später */
export async function runAutomationAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId").trim();
  const automationId = text(form, "automationId").trim();
  if (projectId === "" || automationId === "") return { ok: false, error: await tr("automations.error.invalid") };
  try {
    await api.runAutomation(projectId, automationId);
  } catch (error) {
    return await automationFail(error);
  }
  revalidatePath(automationsPagePath(projectId));
  return { ok: true, message: await tr("automations.runRequested") };
}
// ---- Benachrichtigungen ---------------------------------------------------------------------------------------------------

const notificationsPath = (projectId: string): string => (projectId === "" ? "/admin/notifications" : `/projects/${projectId}`);

/** Ziel speichern (Projekt) oder Vorlage speichern (ohne `projectId`); Feld `targetId` = `new` legt an */
export async function saveNotificationAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId");
  const { body, error } = targetBodyFromForm((k) => (form.has(k) ? text(form, k) : undefined), form.getAll("events").map(String));
  if (error) return { ok: false, error: await tr(`notifications.error.${error}`) };
  try {
    const existing = projectId === "" ? (await api.getNotificationTemplates()).templates : (await api.getProjectNotifications(projectId)).targets;
    const given = text(form, "targetId");
    const id = given !== "" && given !== "new" ? given : suggestTargetId(String(body["name"]), existing.map((t) => t.id));
    if (projectId === "") await api.putNotificationTemplate(id, body);
    else await api.putProjectNotification(projectId, id, body);
  } catch (e) {
    return await fail(e);
  }
  revalidatePath(notificationsPath(projectId));
  return { ok: true, message: await tr("notifications.actions.saved") };
}

export async function deleteNotificationAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId");
  const id = text(form, "targetId");
  if (id === "") return { ok: false, error: await tr("notifications.error.invalid") };
  try {
    if (projectId === "") await api.deleteNotificationTemplate(id);
    else await api.deleteProjectNotification(projectId, id);
  } catch (e) {
    return await fail(e);
  }
  revalidatePath(notificationsPath(projectId));
  return { ok: true, message: await tr("notifications.actions.deleted") };
}

/** Testknopf: sendet eine Testnachricht; die Meldung nennt nur den Code */
export async function testNotificationAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId");
  const id = text(form, "targetId");
  if (projectId === "" || id === "") return { ok: false, error: await tr("notifications.error.invalid") };
  let result: NotificationTestResult;
  try {
    result = await api.testProjectNotification(projectId, id);
  } catch (e) {
    return await fail(e);
  }
  const { t } = await getT();
  const detail = t(testCodeKey(result.code), { code: result.code });
  return result.ok ? { ok: true, message: detail } : { ok: false, error: detail };
}

export async function adoptNotificationTemplateAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId");
  const templateId = text(form, "templateId");
  if (projectId === "" || templateId === "") return { ok: false, error: await tr("notifications.error.invalid") };
  try {
    const out = await api.adoptNotificationTemplate(projectId, templateId);
    revalidatePath(notificationsPath(projectId));
    return out.missingSecrets.length > 0 ? { ok: true, message: await tr("notifications.actions.adoptedMissing", { names: out.missingSecrets.join(", ") }) } : { ok: true, message: await tr("notifications.actions.adopted") };
  } catch (e) {
    return await fail(e);
  }
}

/** Folge-Ticket für offene Review-Befunde anlegen (`create`) oder verwerfen (`dismiss`); Recht und Zustand prüft der Server. */
export async function followUpAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const taskId = text(form, "taskId");
  const action = text(form, "action");
  if (taskId === "" || (action !== "create" && action !== "dismiss")) return { ok: false, error: await tr("actions.unknownAction") };
  try {
    await api.followUpAction(taskId, action);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath(`/tasks/${taskId}`);
  return { ok: true, message: await tr(action === "create" ? "followUp.created" : "followUp.dismissed") };
}

/** Analyse-Lauf von Hand starten (Entscheidung 0043, Baustein C); Einstellung, Plugin und Recht prüft der Server (409/403). */
export async function analyzeAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId");
  if (projectId === "") return { ok: false, error: await tr("actions.projectMissing") };
  try {
    await api.startAnalysis(projectId);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath(`/projects/${projectId}`);
  return { ok: true, message: await tr("analyzer.started") };
}

/** Vorschlag des Analyse-Laufs bestätigen (legt eine Aufgabe an) oder verwerfen; nur ein Mensch mit Recht (der Server prüft). */
export async function proposalAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId");
  const proposalId = text(form, "proposalId");
  const action = text(form, "action");
  if (projectId === "" || proposalId === "" || (action !== "confirm" && action !== "dismiss")) return { ok: false, error: await tr("actions.unknownAction") };
  try {
    await api.decideProposal(projectId, proposalId, action);
  } catch (error) {
    return await fail(error);
  }
  revalidatePath(`/projects/${projectId}`);
  revalidatePath("/");
  return { ok: true, message: await tr(action === "confirm" ? "analyzer.confirmed" : "analyzer.dismissed") };
}

/**
 * Weitere Repos des Projekts speichern (Entscheidung 0039, Baustein C). Das Feld `repos` ist die Liste als JSON (aus dem Formular der
 * Oberfläche); der Server prüft sie (400 `repos_invalid` mit allen Problemen).
 */
export async function saveReposAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId");
  if (projectId === "") return { ok: false, error: await tr("actions.projectMissing") };
  let repos: unknown;
  try {
    repos = JSON.parse(text(form, "repos"));
  } catch {
    return { ok: false, error: await tr("repos.saveError") };
  }
  if (!Array.isArray(repos) || repos.length > MAX_EXTRA_REPOS) return { ok: false, error: await tr("repos.error.tooMany", { max: MAX_EXTRA_REPOS }) };
  try {
    await api.saveProjectRepos(projectId, repos as Parameters<typeof api.saveProjectRepos>[1]);
  } catch (error) {
    if (error instanceof ServerError) {
      const problems = (error.details as { problems?: unknown } | undefined)?.problems;
      if (Array.isArray(problems) && problems.length > 0) return { ok: false, error: `${await tr("repos.saveError")} ${problems.map(String).join("; ")}` };
    }
    return await fail(error);
  }
  revalidatePath(`/projects/${projectId}`);
  return { ok: true, message: await tr("repos.saved") };
}

/** Verbindungstest: ohne `repoId` alle Repos; rein lesend. Die Antwort enthält nur Code und gekürzten Text je Repo. */
export async function checkReposAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const projectId = text(form, "projectId");
  const repoId = text(form, "repoId");
  if (projectId === "") return { ok: false, error: await tr("actions.projectMissing") };
  try {
    const { results } = await api.checkProjectRepos(projectId, repoId === "" ? undefined : repoId);
    return { ok: results.every((r) => r.ok), repoChecks: results.map((r) => ({ id: r.id, ok: r.ok, code: r.code, text: r.text })) };
  } catch (error) {
    return await fail(error);
  }
}

/** Verbindungstest eines Plugins (rein lesend, Server prüft das Recht). Zurück gehen nur Code, Teilprüfungen, Version und Benutzer; nie Rohtexte. */
export async function checkPluginAction(_prev: ActionState | undefined, form: FormData): Promise<ActionState> {
  const name = text(form, "plugin");
  if (name === "") return { ok: false, error: await tr("actions.pluginMissing") };
  try {
    const r = await api.checkPlugin(name);
    return { ok: r.ok, pluginCheck: { ok: r.ok, code: r.code, checks: r.checks.map((c) => ({ id: c.id, status: c.status })), ...(r.version !== undefined ? { version: r.version } : {}), ...(r.user !== undefined ? { user: r.user } : {}) } };
  } catch (error) {
    return await fail(error);
  }
}
