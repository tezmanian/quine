"use client";

import Link from "next/link";
import { useActionState, useEffect, useRef, useState, type ReactNode } from "react";
import { adoptMcpTemplateAction, deleteMcpServerAction, saveMcpServerAction, saveMcpTemplateAction, testMcpServerAction, type McpActionState } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { FormFeedback } from "@/components/form-feedback";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, NativeSelect, Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/i18n/provider";
import { EMPTY_FORM, MAX_SERVERS_PER_PROJECT, TEST_POLL_MS, TEST_TIMEOUT_MS, formFromServer, isWaiting, missingSecretsOf, testState, toolRows, unknownToolNames, type McpFormInput, type TestState } from "@/lib/mcp";
import type { McpServerView, McpTestView, SecretMeta } from "@/lib/types";

export interface McpServersProps {
  projectId: string;
  servers: McpServerView[];
  /** Globale Vorlagen */
  templates?: McpServerView[];
  /** Metadaten der Geheimnisse (nur Namen und Geltungsbereich; nie Werte) */
  secrets?: SecretMeta[];
  /** Je Server: Namen der Agenten, denen er zugeordnet ist */
  assignments: Record<string, string[]>;
  /** `false`: kein `QUINE_SECRETS_KEY` auf dem Server */
  secretsAvailable?: boolean;
  /** Nur lesen (Maintainer): Liste ohne Schreib- und Testknöpfe, ohne Geheimnis-Metadaten; gilt ohne `configureMcp` */
  readOnly?: boolean;
}

/** Fehlermeldung mit den Problemen des Servers (Liste, unverändert) */
function Problems({ state }: { state: McpActionState | undefined }) {
  if (!state || state.ok) return null;
  return (
    <div data-testid="mcp-problems">
      <FormFeedback state={state} />
      {state.problems && state.problems.length > 0 && (
        <ul className="mt-1 list-disc space-y-0.5 pl-6 text-xs text-red-800">
          {state.problems.map((p, i) => (
            <li key={`${i}-${p}`}>{p}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Zustand und Ergebnis des Testaufrufs: Anfrage, danach Abfrage mit Zeitgrenze; ohne Antwort „keine Antwort“ statt endlosem Warten */
export function McpTest({ projectId, server }: { projectId: string; server: McpServerView }) {
  const t = useT();
  const [view, setView] = useState<McpTestView | undefined>(undefined);
  const [started, setStarted] = useState<number | undefined>(undefined);
  const [now, setNow] = useState(0);
  const [error, setError] = useState<string | undefined>(undefined);
  const busy = useRef(false);

  const call = async (step: "request" | "poll"): Promise<void> => {
    if (busy.current) return;
    busy.current = true;
    try {
      const form = new FormData();
      form.set("projectId", projectId);
      form.set("serverId", server.id);
      form.set("step", step);
      const out = await testMcpServerAction(undefined, form);
      if (out.ok && out.test) {
        setView(out.test);
        setError(undefined);
      } else if (!out.ok) setError(out.error);
    } finally {
      busy.current = false;
    }
  };

  const waited = started === undefined ? 0 : now - started;
  const state: TestState = started === undefined && view === undefined ? "idle" : testState(view, waited, TEST_TIMEOUT_MS);

  useEffect(() => {
    if (started === undefined || !isWaiting(state)) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      void call("poll");
    }, TEST_POLL_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started, state]);

  const start = (): void => {
    const at = Date.now();
    setStarted(at);
    setNow(at);
    setView({ status: "pending" });
    setError(undefined);
    void call("request");
  };
  const result = view?.result;
  const rows = result?.tools ? toolRows(result.tools, server.tools, server.toolNames ?? []) : [];
  const unknown = result?.tools && server.tools === "list" ? unknownToolNames(result.tools, server.toolNames ?? []) : [];
  return (
    <div className="space-y-2" data-testid={`mcp-test-${server.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" onClick={start} disabled={isWaiting(state)} data-testid={`mcp-test-run-${server.id}`}>
          {t("mcp.test.run")}
        </Button>
        {isWaiting(state) && (
          <Button type="button" size="sm" variant="ghost" onClick={() => void call("poll")} data-testid={`mcp-test-refresh-${server.id}`}>
            {t("mcp.test.refresh")}
          </Button>
        )}
        {state !== "idle" && (
          <Badge variant={state === "ok" ? "success" : state === "failed" || state === "timeout" ? "destructive" : "info"} data-testid={`mcp-test-state-${server.id}`}>
            {t(`mcp.test.state.${state}`)}
          </Badge>
        )}
      </div>
      {state === "timeout" && (
        <Alert variant="warning" data-testid={`mcp-test-timeout-${server.id}`}>
          {t("mcp.test.timeout", { seconds: Math.round(TEST_TIMEOUT_MS / 1000) })}
        </Alert>
      )}
      {error && <Alert variant="destructive" data-testid={`mcp-test-error-${server.id}`}>{error}</Alert>}
      {state === "failed" && result && (
        <Alert variant="destructive" data-testid={`mcp-test-failed-${server.id}`}>
          {result.error ?? t("mcp.test.failedUnknown")}
        </Alert>
      )}
      {result?.warnings && result.warnings.length > 0 && (
        <ul className="list-disc pl-6 text-xs text-amber-900" data-testid={`mcp-test-warnings-${server.id}`}>
          {result.warnings.map((w, i) => (
            <li key={`${i}-${w}`}>{w}</li>
          ))}
        </ul>
      )}
      {state === "ok" && (
        <div className="space-y-1" data-testid={`mcp-test-tools-${server.id}`}>
          <p className="text-xs text-muted-foreground">{t("mcp.test.toolCount", { count: rows.length })}</p>
          {rows.length > 0 && (
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="text-muted-foreground">
                  <th className="py-1 pr-3 font-medium">{t("mcp.test.tool")}</th>
                  <th className="py-1 pr-3 font-medium">{t("mcp.test.kind")}</th>
                  <th className="py-1 font-medium">{t("mcp.test.allowed")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.name} data-testid={`mcp-tool-${r.name}`}>
                    <td className="py-0.5 pr-3 font-mono">{r.name}</td>
                    <td className="py-0.5 pr-3">{r.readOnly ? t("mcp.test.readOnly") : t("mcp.test.writes")}</td>
                    <td className="py-0.5">{r.allowed ? t("mcp.test.yes") : t("mcp.test.no")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {unknown.length > 0 && (
            <p className="text-xs text-amber-900" data-testid={`mcp-test-unknown-${server.id}`}>
              {t("mcp.test.unknownTools", { names: unknown.join(", ") })}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function Field({ label, help, htmlFor, problems, testId, children }: { label: string; help?: string; htmlFor: string; problems?: string[] | undefined; testId: string; children: ReactNode }) {
  return (
    <div className="space-y-1" data-testid={testId}>
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {help && <p className="text-xs text-muted-foreground">{help}</p>}
      {problems?.map((p, i) => (
        <p key={`${i}-${p}`} role="alert" className="text-xs text-red-700">
          {p}
        </p>
      ))}
    </div>
  );
}

/** Formular eines Servers: anlegen oder bearbeiten; stdio- und http-Felder je nach Art */
/** Mit `template` legt das Formular eine globale Vorlage an (ohne Projekt, ohne Testaufruf) */
export function McpServerForm({ projectId, initial, isNew, onDone, template = false }: { projectId?: string; initial: McpFormInput; isNew: boolean; onDone: () => void; template?: boolean }) {
  const t = useT();
  const [state, run, pending] = useActionState<McpActionState | undefined, FormData>(template ? saveMcpTemplateAction : saveMcpServerAction, undefined);
  const [kind, setKind] = useState(initial.kind);
  const [tools, setTools] = useState(initial.tools);
  const [internal, setInternal] = useState(initial.internal);
  const fp = state?.fieldProblems ?? {};
  const http = kind === "http";
  const id = (f: string): string => `mcp-${initial.id || "new"}-${f}`;
  useEffect(() => {
    if (state?.ok) onDone();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);
  return (
    <form action={run} className="space-y-3 rounded-md border p-3" data-testid="mcp-form" autoComplete="off">
      {projectId !== undefined && <input type="hidden" name="projectId" value={projectId} />}
      <input type="hidden" name="isNew" value={isNew ? "yes" : "no"} />
      {!isNew && <input type="hidden" name="id" value={initial.id} />}
      {isNew && (
        <Field label={t("mcp.field.id")} help={t("mcp.field.idHelp")} htmlFor={id("id")} problems={fp["id"]} testId="mcp-field-id">
          <Input id={id("id")} name="id" maxLength={40} defaultValue={initial.id} placeholder={t("mcp.field.idPlaceholder")} />
        </Field>
      )}
      <Field label={t("mcp.field.name")} htmlFor={id("name")} problems={fp["name"]} testId="mcp-field-name">
        <Input id={id("name")} name="name" maxLength={80} defaultValue={initial.name} required />
      </Field>
      <Field label={t("mcp.field.kind")} htmlFor={id("kind")} problems={fp["kind"]} testId="mcp-field-kind">
        <NativeSelect id={id("kind")} name="kind" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="stdio">{t("mcp.kind.stdio")}</option>
          <option value="http">{t("mcp.kind.http")}</option>
        </NativeSelect>
      </Field>
      {!http && (
        <>
          <Field label={t("mcp.field.command")} help={t("mcp.field.commandHelp")} htmlFor={id("command")} problems={fp["command"]} testId="mcp-field-command">
            <Input id={id("command")} name="command" maxLength={200} defaultValue={initial.command} className="font-mono" />
          </Field>
          <Field label={t("mcp.field.args")} help={t("mcp.field.argsHelp")} htmlFor={id("args")} problems={fp["args"]} testId="mcp-field-args">
            <Textarea id={id("args")} name="args" rows={3} defaultValue={initial.args} className="font-mono text-xs" />
          </Field>
          <Field label={t("mcp.field.env")} help={t("mcp.field.pairsHelp")} htmlFor={id("env")} problems={fp["env"]} testId="mcp-field-env">
            <Textarea id={id("env")} name="env" rows={3} defaultValue={initial.env} className="font-mono text-xs" autoComplete="off" />
          </Field>
        </>
      )}
      {http && (
        <>
          <Field label={t("mcp.field.url")} help={t("mcp.field.urlHelp")} htmlFor={id("url")} problems={fp["url"]} testId="mcp-field-url">
            <Input id={id("url")} name="url" maxLength={500} defaultValue={initial.url} className="font-mono" placeholder="https://" />
          </Field>
          <Field label={t("mcp.field.headers")} help={t("mcp.field.pairsHelp")} htmlFor={id("headers")} problems={fp["headers"]} testId="mcp-field-headers">
            <Textarea id={id("headers")} name="headers" rows={3} defaultValue={initial.headers} className="font-mono text-xs" autoComplete="off" />
          </Field>
        </>
      )}
      <Field label={t("mcp.field.tools")} help={t(`mcp.toolsHelp.${tools}`)} htmlFor={id("tools")} problems={fp["tools"]} testId="mcp-field-tools">
        <NativeSelect id={id("tools")} name="tools" value={tools} onChange={(e) => setTools(e.target.value)}>
          <option value="read">{t("mcp.tools.read")}</option>
          <option value="list">{t("mcp.tools.list")}</option>
          <option value="all">{t("mcp.tools.all")}</option>
        </NativeSelect>
      </Field>
      {tools === "list" && (
        <Field label={t("mcp.field.toolNames")} help={t("mcp.field.toolNamesHelp")} htmlFor={id("toolNames")} problems={fp["toolNames"]} testId="mcp-field-toolNames">
          <Textarea id={id("toolNames")} name="toolNames" rows={3} defaultValue={initial.toolNames} className="font-mono text-xs" />
        </Field>
      )}
      <Field label={t("mcp.field.network")} help={t("mcp.field.networkHelp")} htmlFor={id("network")} problems={fp["network"]} testId="mcp-field-network">
        <Textarea id={id("network")} name="network" rows={2} defaultValue={initial.network} className="font-mono text-xs" />
      </Field>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" name="enabled" defaultChecked={initial.enabled} className="h-4 w-4" data-testid="mcp-enabled" />
        <span>{t("mcp.field.enabled")}</span>
      </label>
      <div className="space-y-1">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="internal" checked={internal} onChange={(e) => setInternal(e.target.checked)} className="h-4 w-4" data-testid="mcp-internal" />
          <span>{t("mcp.field.internal")}</span>
        </label>
        <p className="text-xs text-muted-foreground">{t("mcp.field.internalHelp")}</p>
        {internal && (
          <Alert variant="warning" data-testid="mcp-internal-warning">
            {t("mcp.field.internalWarning")}
          </Alert>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={pending} data-testid="mcp-save">
          {t("mcp.save")}
        </Button>
        <Button type="button" variant="outline" onClick={onDone} data-testid="mcp-cancel">
          {t("mcp.cancel")}
        </Button>
      </div>
      <Problems state={state} />
      {state?.ok && <FormFeedback state={state} />}
    </form>
  );
}

/** Löschen mit Rückfrage; ist der Server noch einem Agenten zugeordnet, nennt die Fehlermeldung die Agenten */
function DeleteServer({ projectId, server }: { projectId: string; server: McpServerView }) {
  const t = useT();
  const [state, run, pending] = useActionState<McpActionState | undefined, FormData>(deleteMcpServerAction, undefined);
  const [asking, setAsking] = useState(false);
  return (
    <form action={run} className="inline-flex flex-col gap-1">
      <input type="hidden" name="projectId" value={projectId} />
      <input type="hidden" name="serverId" value={server.id} />
      {!asking ? (
        <Button type="button" size="sm" variant="destructive" onClick={() => setAsking(true)} data-testid={`mcp-delete-${server.id}`}>
          {t("mcp.delete")}
        </Button>
      ) : (
        <span className="inline-flex items-center gap-2 text-xs">
          {t("mcp.deleteAsk", { name: server.name })}
          <Button type="submit" size="sm" variant="destructive" disabled={pending} data-testid={`mcp-delete-confirm-${server.id}`}>
            {t("mcp.deleteConfirm")}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setAsking(false)}>
            {t("mcp.cancel")}
          </Button>
        </span>
      )}
      <Problems state={state} />
    </form>
  );
}

function ServerRow({ projectId, server, assigned, onEdit, readOnly = false }: { projectId: string; server: McpServerView; assigned: string[]; onEdit: () => void; readOnly?: boolean }) {
  const t = useT();
  return (
    <li className="space-y-2 rounded-md border p-3" data-testid={`mcp-row-${server.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium" data-testid={`mcp-name-${server.id}`}>
          {server.name}
        </span>
        <span className="font-mono text-xs text-muted-foreground">{server.id}</span>
        <Badge variant="secondary">{t(`mcp.kind.${server.kind}`)}</Badge>
        <Badge variant="outline" data-testid={`mcp-tools-${server.id}`}>
          {t(`mcp.tools.${server.tools}`)}
        </Badge>
        <Badge variant={server.enabled ? "success" : "outline"} data-testid={`mcp-enabled-${server.id}`}>
          {server.enabled ? t("mcp.badge.on") : t("mcp.badge.off")}
        </Badge>
        {server.internal && (
          <Badge variant="warning" data-testid={`mcp-internal-${server.id}`}>
            {t("mcp.badge.internal")}
          </Badge>
        )}
      </div>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-xs">
        <dt className="text-muted-foreground">{t("mcp.row.target")}</dt>
        <dd className="font-mono">{server.kind === "http" ? server.url : [server.command, ...(server.args ?? [])].join(" ")}</dd>
        <dt className="text-muted-foreground">{t("mcp.row.hosts")}</dt>
        <dd className="font-mono" data-testid={`mcp-hosts-${server.id}`}>
          {server.network.length > 0 ? server.network.join(", ") : t("mcp.row.noHosts")}
        </dd>
        {server.tools === "list" && (
          <>
            <dt className="text-muted-foreground">{t("mcp.row.toolNames")}</dt>
            <dd className="font-mono">{(server.toolNames ?? []).join(", ")}</dd>
          </>
        )}
        <dt className="text-muted-foreground">{t("mcp.row.agents")}</dt>
        <dd data-testid={`mcp-agents-${server.id}`}>{assigned.length > 0 ? assigned.join(", ") : t("mcp.row.noAgents")}</dd>
      </dl>
      {!readOnly && (
      <div className="flex flex-wrap items-start gap-2">
        <Button type="button" size="sm" variant="outline" onClick={onEdit} data-testid={`mcp-edit-${server.id}`}>
          {t("mcp.edit")}
        </Button>
        <DeleteServer projectId={projectId} server={server} />
      </div>
      )}
      {!readOnly && <McpTest projectId={projectId} server={server} />}
    </li>
  );
}

/** „Vorlage übernehmen“: kopiert eine globale Vorlage in das Projekt und nennt fehlende Geheimnisse */
function AdoptForm({ projectId, templates, secrets, taken }: { projectId: string; templates: McpServerView[]; secrets: SecretMeta[]; taken: readonly string[] }) {
  const t = useT();
  const [state, run, pending] = useActionState<McpActionState | undefined, FormData>(adoptMcpTemplateAction, undefined);
  const [chosen, setChosen] = useState("");
  const template = templates.find((x) => x.id === chosen);
  const missing = template ? missingSecretsOf(template, secrets, projectId) : [];
  if (templates.length === 0) return <p className="text-xs text-muted-foreground" data-testid="mcp-no-templates">{t("mcp.template.none")}</p>;
  return (
    <form action={run} className="space-y-2" data-testid="mcp-adopt-form">
      <input type="hidden" name="projectId" value={projectId} />
      <div className="flex flex-wrap items-center gap-2">
        <Label htmlFor="mcp-template">{t("mcp.template.label")}</Label>
        <NativeSelect id="mcp-template" name="templateId" className="w-auto" value={chosen} onChange={(e) => setChosen(e.target.value)}>
          <option value="" disabled>
            {t("mcp.template.choose")}
          </option>
          {templates.map((x) => (
            <option key={x.id} value={x.id}>
              {x.name} ({x.id}){taken.includes(x.id) ? ` – ${t("mcp.template.taken")}` : ""}
            </option>
          ))}
        </NativeSelect>
        {template && taken.includes(template.id) && (
          <Input name="id" className="w-48" maxLength={40} placeholder={t("mcp.template.newId")} aria-label={t("mcp.template.newId")} data-testid="mcp-adopt-id" />
        )}
        <Button type="submit" size="sm" variant="outline" disabled={pending || chosen === ""} data-testid="mcp-adopt">
          {t("mcp.template.adopt")}
        </Button>
      </div>
      {missing.length > 0 && (
        <Alert variant="warning" data-testid="mcp-missing-secrets">
          {t("mcp.template.missing", { secrets: missing.join(", ") })} <Link href="/admin/secrets" className="underline">{t("mcp.template.toSecrets")}</Link>
        </Alert>
      )}
      {state && !state.ok && <Problems state={state} />}
      {state?.ok && (
        <Alert variant={state.missingSecrets && state.missingSecrets.length > 0 ? "warning" : "success"} data-testid="mcp-adopt-result">
          {state.message} {state.missingSecrets && state.missingSecrets.length > 0 && <Link href="/admin/secrets" className="underline">{t("mcp.template.toSecrets")}</Link>}
        </Alert>
      )}
    </form>
  );
}

/**
 * Abschnitt „MCP-Server“ im Reiter „Agenten“ eines Projekts (Entscheidung 0037, Baustein B). Nur für Admins (`configureMcp`, global);
 * der Server prüft jede Anfrage selbst. Geheimnisse erscheinen hier nur als Verweis `secret:<name>`.
 */
export function McpServers({ projectId, servers, templates = [], secrets = [], assignments, secretsAvailable = true, readOnly = false }: McpServersProps) {
  const t = useT();
  const allowed = useCan("configureMcp");
  const [editing, setEditing] = useState<string | undefined>(undefined);
  if (readOnly) return <ReadOnlyServers servers={servers} assignments={assignments} />;
  if (!allowed) return null;
  const full = servers.length >= MAX_SERVERS_PER_PROJECT;
  const current = editing === undefined || editing === "new" ? undefined : servers.find((s) => s.id === editing);
  return (
    <Card data-testid="mcp-servers">
      <CardHeader>
        <CardTitle>{t("mcp.title")}</CardTitle>
        <CardDescription>{t("mcp.intro", { max: MAX_SERVERS_PER_PROJECT })}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!secretsAvailable && (
          <Alert variant="warning" data-testid="mcp-secrets-unavailable">
            {t("mcp.secrets.unavailableShort")}
          </Alert>
        )}
        {servers.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="mcp-empty">
            {t("mcp.empty")}
          </p>
        ) : (
          <ul className="space-y-2" data-testid="mcp-list">
            {servers.map((s) => (
              <ServerRow key={s.id} projectId={projectId} server={s} assigned={assignments[s.id] ?? []} onEdit={() => setEditing(s.id)} />
            ))}
          </ul>
        )}
        {editing === undefined ? (
          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" size="sm" disabled={full} onClick={() => setEditing("new")} data-testid="mcp-add">
              {t("mcp.add")}
            </Button>
            {full && <span className="text-xs text-muted-foreground">{t("mcp.limitReached", { max: MAX_SERVERS_PER_PROJECT })}</span>}
          </div>
        ) : editing === "new" ? (
          <McpServerForm key="new" projectId={projectId} initial={EMPTY_FORM} isNew onDone={() => setEditing(undefined)} />
        ) : current ? (
          <McpServerForm key={current.id} projectId={projectId} initial={formFromServer(current)} isNew={false} onDone={() => setEditing(undefined)} />
        ) : null}
        {!full && <AdoptForm projectId={projectId} templates={templates} secrets={secrets} taken={servers.map((s) => s.id)} />}
      </CardContent>
    </Card>
  );
}

/** Schreibgeschützte Ansicht für Maintainer: Name, Ziel, Hosts, Werkzeuge, Zuordnung; Geheimnisse nur als Verweisnamen, keine Knöpfe */
function ReadOnlyServers({ servers, assignments }: { servers: McpServerView[]; assignments: Record<string, string[]> }) {
  const t = useT();
  return (
    <Card data-testid="mcp-servers-readonly">
      <CardHeader>
        <CardTitle>{t("mcp.title")}</CardTitle>
        <CardDescription data-testid="mcp-readonly-note">{t("mcp.readOnlyNote")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {servers.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="mcp-empty">
            {t("mcp.empty")}
          </p>
        ) : (
          <ul className="space-y-2" data-testid="mcp-list">
            {servers.map((s) => (
              <ServerRow key={s.id} projectId="" server={s} assigned={assignments[s.id] ?? []} onEdit={() => undefined} readOnly />
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
