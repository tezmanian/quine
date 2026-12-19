"use client";

import Link from "next/link";
import { useActionState, useState, type ReactNode } from "react";
import { resetAgentFieldAction, saveAgentAction, saveAgentDefaultsAction, type ActionState } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { FieldHelp, LabelWithHelp, helpId } from "@/components/field-help";
import { FormFeedback } from "@/components/form-feedback";
import { Alert } from "@/components/ui/alert";
import { AgentHistory } from "@/components/agent-history";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect, Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/i18n/provider";
import { MAX_FOCUS_LENGTH, MAX_PROMPT_LENGTH, MAX_SUBAGENTS, fieldVisibility, focusRequired, hasUsage, isOverridden, skillsSummary, visibleFields } from "@/lib/agents";
import { MAX_SERVERS_PER_AGENT } from "@/lib/mcp";
import { modelLabel } from "@/lib/model-label";
import type { AgentField, AgentFields, AgentHistoryEntry, AgentRoleId, AgentView, McpServerView, PluginCapabilities } from "@/lib/types";

export interface AgentFormProps {
  /** `project`: Agent eines Projekts mit Vererbung; `defaults`: Standard einer Rolle (alle Felder, keine Vererbung) */
  mode: "project" | "defaults";
  projectId?: string;
  role: AgentRoleId;
  /** Vorhandener Agent (Projekt); fehlt bei einem neuen */
  agent?: AgentView;
  /** Standard der Rolle (Quelle der Vererbung) */
  defaults: AgentFields;
  /** Werte, mit denen das Formular startet (wirksame Werte bzw. die Standards) */
  initial: AgentFields;
  pluginNames: string[];
  /** Fähigkeiten je Plugin-Kennung; fehlt ein Eintrag, sind alle Felder sichtbar */
  capabilities: Record<string, PluginCapabilities | undefined>;
  /** Andere aktive Agenten derselben Rolle (für die Pflicht des Schwerpunkts) */
  otherActive: number;
  repoSkillNames?: string[];
  /** Standards: so viele Projekte erben (nur Anzeige, wenn bekannt) */
  inheriting?: number;
  /** Verlauf des Agenten (Projekt, vorhandener Agent); `null`: Laden schlug fehl */
  history?: AgentHistoryEntry[] | null;
  /** Standards: zuletzt genutztes Modell der Rolle (Projekt: kommt aus `agent.lastModel`) */
  lastModel?: string | undefined;
  /** Version der Liste (Projekt) bzw. der Standards beim Anzeigen; geht beim Speichern mit (409 bei gleichzeitiger Änderung) */
  version?: string | undefined;
  /** MCP-Server des Projekts für die Zuordnung (nur Admins bekommen die Liste); fehlt sie, erscheint das Feld nicht und die Zuordnung bleibt unverändert */
  mcpServers?: McpServerView[];
}

const BASE_ID = "agent";

/** Rollenteil von Quine: fest und nur lesend; ein Agent kann ihn weder ersetzen noch abschwächen (Entscheidung 0036, Abschnitt 6). */
export function RolePart({ role }: { role: AgentRoleId }) {
  const t = useT();
  return (
    <section className="space-y-2 rounded-md border bg-muted p-3 text-sm" aria-labelledby="role-part-title" data-testid="role-part">
      <h3 id="role-part-title" className="font-semibold">
        {t("agents.rolePart.title")}
      </h3>
      <p className="text-xs text-muted-foreground">{t("agents.rolePart.hint")}</p>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-xs">
        <dt className="text-muted-foreground">{t("agents.rolePart.who")}</dt>
        <dd>{t(`agents.role.${role}.title`)}</dd>
        <dt className="text-muted-foreground">{t("agents.rolePart.output")}</dt>
        <dd data-testid="role-part-output">{t(`agents.role.${role}.output`)}</dd>
        <dt className="text-muted-foreground">{t("agents.rolePart.safety")}</dt>
        <dd>{t("agents.rolePart.safetyText")}</dd>
      </dl>
      <div className="space-y-1">
        <p className="text-xs font-semibold">{t("agents.rolePart.frameTitle")}</p>
        <p className="whitespace-pre-line rounded-md bg-background p-2 text-xs text-muted-foreground" data-testid="role-part-frame">
          {t(`agents.rolePart.frame.${role}`)}
        </p>
      </div>
    </section>
  );
}

function valueText(t: ReturnType<typeof useT>, value: AgentFields[AgentField]): string {
  if (typeof value === "boolean") return value ? t("agents.on") : t("agents.off");
  if (value === "on" || value === "off") return value === "on" ? t("agents.on") : t("agents.off");
  if (Array.isArray(value)) return value.length === 0 ? t("agents.empty") : value.join(", ");
  if (value === "") return t("agents.empty");
  return String(value);
}

/** Zeile eines Feldes: Beschriftung, bei Vererbung „angepasst“/„erbt“ mit Standardwert und „zurück auf Standard“ */
function Row({ field, label, help, htmlFor, inherit, overridden, defaultValue, error, children }: { field: AgentField; label: string; help?: string; htmlFor: string; inherit: boolean; overridden: boolean; defaultValue: AgentFields[AgentField]; error?: string | undefined; children: ReactNode }) {
  const t = useT();
  return (
    <div className="space-y-1" data-testid={`field-${field}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Label htmlFor={htmlFor}>
          {help ? <LabelWithHelp help={<FieldHelp id={helpId(htmlFor)}>{help}</FieldHelp>}>{label}</LabelWithHelp> : label}
        </Label>
        {inherit &&
          (overridden ? (
            <>
              <Badge variant="info" data-testid={`custom-${field}`}>
                {t("agents.badge.custom")}
              </Badge>
              <span className="text-xs text-muted-foreground" data-testid={`default-${field}`}>
                {t("agents.defaultValue", { value: valueText(t, defaultValue) })}
              </span>
              <button type="submit" form="agent-reset-form" name="field" value={field} className="text-xs underline" data-testid={`reset-${field}`}>
                {t("agents.resetField")}
              </button>
            </>
          ) : (
            <span className="text-xs text-muted-foreground" data-testid={`inherits-${field}`}>
              {t("agents.inheritsField", { value: valueText(t, defaultValue) })}
            </span>
          ))}
      </div>
      {children}
      {error && (
        <p role="alert" className="text-xs text-red-700" data-testid={`error-${field}`}>
          {error}
        </p>
      )}
    </div>
  );
}

/** Skills mit Quelle (Repo/Quine) und Verfügbarkeit; fehlende rot, ohne Abgleich „noch nicht geprüft“ */
export function SkillsInfo({ agent, skills, repoNames }: { agent?: AgentView | undefined; skills: string; repoNames: string[] }) {
  const t = useT();
  const sum = skillsSummary(skills, agent?.skillsCheck, repoNames);
  return (
    <div className="space-y-1 text-xs" data-testid="skills-info">
      {sum.mode === "none" && <p className="text-muted-foreground">{t("agents.skills.none")}</p>}
      {sum.mode === "all" && (
        <p className="text-muted-foreground" data-testid="skills-all">
          {sum.found.length > 0 ? t("agents.skills.all", { names: sum.found.join(", ") }) : t("agents.skills.allEmpty")}
        </p>
      )}
      {sum.entries.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {sum.entries.map((e) => (
            <li key={e.raw} data-testid={`skill-${e.name}`}>
              <Badge variant={e.status === "missing" ? "destructive" : e.status === "available" ? "success" : "outline"}>
                {e.name} · {t(`agents.skills.source.${e.source}`)} · {t(`agents.skills.status.${e.status}`)}
              </Badge>
              {e.conflict === true && (
                <span className="ml-1 text-xs text-muted-foreground" data-testid={`skill-conflict-${e.name}`}>
                  {t("agents.skills.conflict")}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {sum.mode !== "none" && sum.unchecked && (
        <p className="text-muted-foreground" data-testid="skills-unchecked">
          {t("agents.skills.unchecked")}
        </p>
      )}
    </div>
  );
}

/** Checkboxen der Projekt-Server (höchstens ${MAX_SERVERS_PER_AGENT} je Agent); zugeordnete, aber gelöschte Server bleiben sichtbar, damit nichts stillschweigend wegfällt */
export function McpAssignment({ id, servers, selected, disabled }: { id: string; servers: McpServerView[]; selected: string[]; disabled: boolean }) {
  const t = useT();
  const [checked, setChecked] = useState<string[]>(selected);
  const known = new Set(servers.map((s) => s.id));
  const entries = [...servers.map((s) => ({ id: s.id, name: s.name, enabled: s.enabled, known: true })), ...selected.filter((s) => !known.has(s)).map((s) => ({ id: s, name: s, enabled: true, known: false }))];
  if (entries.length === 0) return <p className="text-xs text-muted-foreground" data-testid="mcp-assign-none">{t("mcp.agent.none")}</p>;
  const toggle = (sid: string): void => setChecked((c) => (c.includes(sid) ? c.filter((x) => x !== sid) : [...c, sid]));
  return (
    <div className="space-y-1" id={id} data-testid="mcp-assign">
      {entries.map((e) => (
        <label key={e.id} className="flex items-center gap-2 text-sm" data-testid={`mcp-assign-${e.id}`}>
          <input type="checkbox" name="mcpServers" value={e.id} checked={checked.includes(e.id)} onChange={() => toggle(e.id)} disabled={disabled} className="h-4 w-4" />
          <span>{e.name}</span>
          <span className="font-mono text-xs text-muted-foreground">{e.id}</span>
          {!e.enabled && <Badge variant="outline">{t("mcp.agent.disabled")}</Badge>}
          {!e.known && <Badge variant="destructive">{t("mcp.agent.unknown")}</Badge>}
        </label>
      ))}
      {checked.length > MAX_SERVERS_PER_AGENT && (
        <p role="alert" className="text-xs text-red-700" data-testid="mcp-assign-limit">
          {t("mcp.agent.tooMany", { max: MAX_SERVERS_PER_AGENT })}
        </p>
      )}
      {entries.some((e) => !e.enabled && checked.includes(e.id)) && <p className="text-xs text-amber-900">{t("mcp.agent.disabledHint")}</p>}
    </div>
  );
}

/** Kosten nur, wenn der Server sie je Agent liefert (0035) */
function UsageBlock({ agent }: { agent: AgentView }) {
  const t = useT();
  if (!hasUsage(agent)) return null;
  const u = agent.usage!;
  return (
    <section className="space-y-1 rounded-md border p-3 text-sm" data-testid="agent-usage">
      <h3 className="font-semibold">
        {t("agents.usage.title")} <span className="text-xs font-normal text-muted-foreground">({t("agents.usage.window")})</span>
      </h3>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-xs">
        {u.runs !== undefined && (
          <>
            <dt className="text-muted-foreground">{t("agents.usage.runs")}</dt>
            <dd>{u.runs}</dd>
          </>
        )}
        {u.tokens !== undefined && (
          <>
            <dt className="text-muted-foreground">{t("agents.usage.tokens")}</dt>
            <dd>{u.tokens}</dd>
          </>
        )}
        {u.costUsd !== undefined && (
          <>
            <dt className="text-muted-foreground">{t("agents.usage.cost")}</dt>
            <dd>{u.costUsd.toFixed(2)} USD</dd>
          </>
        )}
        {u.overridden !== undefined && u.overridden > 0 && (
          <>
            <dt className="text-muted-foreground">{t("agents.usage.overridden", { count: u.overridden })}</dt>
            <dd data-testid="agent-usage-overridden">{u.overridden}</dd>
          </>
        )}
      </dl>
      {u.incomplete === true && (
        <p className="text-xs text-muted-foreground" data-testid="agent-usage-incomplete">
          {t("agents.usage.incomplete")}
        </p>
      )}
    </section>
  );
}

/**
 * Formular eines Agenten (Projekt) bzw. des Standards einer Rolle. Im Projekt zeigt jedes Feld, ob es den Standard erbt oder
 * „angepasst“ ist, mit dem Standardwert und „zurück auf Standard“. Felder, die das gewählte Plugin nicht kann (`capabilities`),
 * fehlen. Gespeichert werden nur Abweichungen vom Standard (Aktion `saveAgentAction`).
 */
export function AgentForm(props: AgentFormProps) {
  const { mode, projectId, role, agent, defaults, initial, pluginNames, capabilities, otherActive, repoSkillNames = [], history } = props;
  const t = useT();
  const canEdit = useCan("configureAgents");
  const project = mode === "project";
  const isNew = project && agent === undefined;
  const [plugin, setPlugin] = useState(initial.plugin);
  const [skills, setSkills] = useState(initial.skills);
  const [state, run, pending] = useActionState<ActionState | undefined, FormData>(project ? saveAgentAction : saveAgentDefaultsAction, undefined);
  const [resetState, reset, resetting] = useActionState(resetAgentFieldAction, undefined);
  const vis = fieldVisibility(capabilities[plugin], role);
  // Die Zuordnung der MCP-Server gibt es nur im Projekt und nur, wenn die Liste der Server vorliegt
  const showMcp = project && vis.mcpServers && props.mcpServers !== undefined;
  const shown = visibleFields(vis).filter((f) => f !== "mcpServers" || showMcp);
  const errors = state?.fieldErrors ?? {};
  const inherit = project && !isNew;
  const own = (f: AgentField): boolean => inherit && isOverridden(agent, f);
  const needFocus = focusRequired(role, otherActive);
  const suffix = project ? (agent?.id ?? "new") : role;
  const id = (f: string): string => `${BASE_ID}-${suffix}-${f}`;
  const disabled = !canEdit;

  const row = (field: AgentField, label: string, control: ReactNode, help?: string) => (
    <Row field={field} label={label} {...(help ? { help } : {})} htmlFor={id(field)} inherit={inherit} overridden={own(field)} defaultValue={defaults[field]} error={errors[field]}>
      {control}
    </Row>
  );

  return (
    <div className="space-y-4" data-testid={project ? "agent-form" : `defaults-form-${role}`}>
      {!project && props.inheriting !== undefined && (
        <p className="text-xs text-muted-foreground" data-testid={`inheriting-${role}`}>
          {t("agents.standards.inheriting", { count: props.inheriting })}
        </p>
      )}
      {project && agent && (
        <form id="agent-reset-form" action={reset} className="hidden">
          <input type="hidden" name="projectId" value={projectId} />
          <input type="hidden" name="agentId" value={agent.id} />
        </form>
      )}
      <form action={run} className="space-y-4">
        {project && <input type="hidden" name="projectId" value={projectId} />}
        {project && <input type="hidden" name="agentId" value={agent?.id ?? "new"} />}
        <input type="hidden" name="role" value={role} />
        {props.version && <input type="hidden" name="version" value={props.version} />}
        <input type="hidden" name="fields" value={shown.join(",")} />
        {isNew && (
          <div className="space-y-1" data-testid="field-id">
            <Label htmlFor={id("id")}>{t("agents.field.id")}</Label>
            <Input id={id("id")} name="id" maxLength={40} placeholder={t("agents.field.idPlaceholder")} disabled={disabled} aria-describedby={helpId(id("id"))} />
            <p id={helpId(id("id"))} className="text-xs text-muted-foreground">
              {t("agents.field.idHelp")}
            </p>
            {errors.id && (
              <p role="alert" className="text-xs text-red-700">
                {errors.id}
              </p>
            )}
          </div>
        )}
        {row("name", t("agents.field.name"), <Input id={id("name")} name="name" defaultValue={initial.name} maxLength={80} required disabled={disabled} />)}
        {pluginNames.length > 0 &&
          row(
            "plugin",
            t("agents.field.plugin"),
            <NativeSelect id={id("plugin")} name="plugin" value={plugin} onChange={(e) => setPlugin(e.target.value)} disabled={disabled}>
              {[...new Set([...pluginNames, plugin])].map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </NativeSelect>,
          )}
        {vis.model && row("model", t("agents.field.model"), <Input id={id("model")} name="model" defaultValue={initial.model} maxLength={128} placeholder={modelLabel({ lastModel: agent?.lastModel ?? props.lastModel }, t)} disabled={disabled} />, t("agents.field.modelHelp"))}
        {vis.effort &&
          row(
            "effort",
            t("agents.field.effort"),
            <NativeSelect id={id("effort")} name="effort" defaultValue={initial.effort} disabled={disabled}>
              <option value="">{t("agents.effortDefault")}</option>
              {vis.efforts.map((e) => (
                <option key={e} value={e}>
                  {t(`agents.effort.${e}`)}
                </option>
              ))}
            </NativeSelect>,
          )}
        {row(
          "focus",
          t(needFocus ? "agents.field.focusRequired" : "agents.field.focus"),
          <Input id={id("focus")} name="focus" defaultValue={initial.focus} maxLength={MAX_FOCUS_LENGTH} required={needFocus} placeholder={t("agents.field.focusPlaceholder")} disabled={disabled} />,
          needFocus ? t("agents.field.focusHelpRequired") : t("agents.field.focusHelp"),
        )}
        {row("prompt", t("agents.field.prompt"), <Textarea id={id("prompt")} name="prompt" rows={6} defaultValue={initial.prompt} maxLength={MAX_PROMPT_LENGTH} className="font-mono text-xs" disabled={disabled} />, t("agents.field.promptHelp"))}
        {vis.skills && (
          <>
            {row(
              "skills",
              t("agents.field.skills"),
              <div className="space-y-2">
                <Input id={id("skills")} name="skills" value={skills} onChange={(e) => setSkills(e.target.value)} maxLength={1000} disabled={disabled} className="font-mono" />
                <SkillsInfo agent={agent} skills={skills} repoNames={repoSkillNames} />
              </div>,
              t("agents.field.skillsHelp"),
            )}
            {row(
              "invokeSkills",
              t("agents.field.invokeSkills"),
              <label className="flex items-center gap-2 text-sm">
                <input id={id("invokeSkills")} type="checkbox" name="invokeSkills" defaultChecked={initial.invokeSkills} disabled={disabled} className="h-4 w-4" />
                <span>{t("agents.field.invokeSkillsHelp")}</span>
              </label>,
            )}
          </>
        )}
        {vis.subagents && (
          <>
            {row(
              "subagents",
              t("agents.field.subagents"),
              <label className="flex items-center gap-2 text-sm">
                <input id={id("subagents")} type="checkbox" name="subagents" defaultChecked={initial.subagents === "on"} disabled={disabled} className="h-4 w-4" />
                <span>{t("agents.field.subagentsHelp")}</span>
              </label>,
            )}
            {row("maxSubagents", t("agents.field.maxSubagents"), <Input id={id("maxSubagents")} name="maxSubagents" type="number" min={1} max={MAX_SUBAGENTS} step={1} defaultValue={initial.maxSubagents} className="w-24" disabled={disabled} />, t("agents.field.maxSubagentsHelp", { max: MAX_SUBAGENTS }))}
          </>
        )}
        {vis.subagentsRoleBlocked && (
          <p className="text-xs text-muted-foreground" data-testid="subagents-role-blocked">
            {t("agents.field.subagentsRoleBlocked")}
          </p>
        )}
        {showMcp && row("mcpServers", t("mcp.agent.field"), <McpAssignment id={id("mcpServers")} servers={props.mcpServers ?? []} selected={initial.mcpServers ?? []} disabled={disabled} />, t("mcp.agent.help", { max: MAX_SERVERS_PER_AGENT }))}
        {row(
          "enabled",
          t("agents.field.enabled"),
          <label className="flex items-center gap-2 text-sm">
            <input id={id("enabled")} type="checkbox" name="enabled" defaultChecked={initial.enabled} disabled={disabled} className="h-4 w-4" />
            <span>{t("agents.field.enabledHelp")}</span>
          </label>,
        )}
        <RolePart role={role} />
        {project && agent && history !== undefined && <AgentHistory entries={history} />}
        {project && agent && <UsageBlock agent={agent} />}
        <div className="flex flex-wrap items-center gap-2">
          {canEdit && (
            <Button type="submit" disabled={pending} data-testid="agent-save">
              {t("settings.save")}
            </Button>
          )}
          {project && (
            <Button asChild variant="outline">
              <Link href={`/projects/${encodeURIComponent(projectId ?? "")}?tab=agents`} data-testid="agent-back">
                {t("agents.back")}
              </Link>
            </Button>
          )}
          {inherit && canEdit && agent && agent.overridden.length > 0 && (
            <button type="submit" form="agent-reset-form" name="field" value="all" disabled={resetting} className="text-sm underline" data-testid="reset-all">
              {t("agents.resetAll")}
            </button>
          )}
        </div>
        <FormFeedback state={state} />
        <FormFeedback state={resetState} />
      </form>
      {!canEdit && <Alert variant="warning">{t("agents.noPermission")}</Alert>}
    </div>
  );
}
