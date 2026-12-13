"use client";

import Link from "next/link";
import { useActionState, type ReactNode } from "react";
import { arrangeAgentAction, copyAgentAction, deleteAgentAction, type ActionState } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { FormFeedback } from "@/components/form-feedback";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { NativeSelect } from "@/components/ui/input";
import { Alert } from "@/components/ui/alert";
import { useT } from "@/i18n/provider";
import { isCustomized, missingSkills, roleGroups, type RoleGroup } from "@/lib/agents";
import { modelLabel } from "@/lib/model-label";
import type { AgentRoleId, AgentView, AgentsView } from "@/lib/types";

/** Agent eines anderen Projekts, aus dem eine Kopie entstehen kann */
export interface CopyOption {
  projectId: string;
  projectName: string;
  agentId: string;
  agentName: string;
  role: AgentRoleId;
}

type Action = (prev: ActionState | undefined, form: FormData) => Promise<ActionState>;

/** Kleiner Knopf mit eigener Server-Aktion; versteckte Felder tragen Projekt, Agent und Parameter. */
function ActionButton({ action, fields, label, testId, variant = "outline", disabled = false }: { action: Action; fields: Record<string, string>; label: ReactNode; testId: string; variant?: "outline" | "ghost" | "destructive"; disabled?: boolean }) {
  const [state, run, pending] = useActionState(action, undefined);
  return (
    <form action={run} className="inline-flex flex-col">
      {Object.entries(fields).map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={v} />
      ))}
      <Button type="submit" size="sm" variant={variant} disabled={disabled || pending} data-testid={testId}>
        {label}
      </Button>
      {state && !state.ok && <FormFeedback state={state} />}
    </form>
  );
}

function AgentRow({ projectId, agent, index, count, canEdit, defaultsName, version }: { projectId: string; agent: AgentView; index: number; count: number; canEdit: boolean; defaultsName: string; version?: string | undefined }) {
  const t = useT();
  const custom = isCustomized(agent);
  const missing = missingSkills(agent);
  const base = { projectId, agentId: agent.id };
  // Reihenfolge und an/aus schreiben die Gesamtliste: die Version vom Anzeigen schützt vor gleichzeitigen Änderungen
  const arrange = { ...base, ...(version ? { version } : {}) };
  return (
    <li className="space-y-1 rounded-md border p-3" data-testid={`agent-row-${agent.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium" data-testid={`agent-name-${agent.id}`}>
          {agent.name}
        </span>
        <span className="font-mono text-xs text-muted-foreground">{agent.id}</span>
        <Badge variant={custom ? "info" : "secondary"} data-testid={`agent-badge-${agent.id}`}>
          {custom ? t("agents.badge.custom") : t("agents.badge.default")}
        </Badge>
        {!agent.enabled && (
          <Badge variant="outline" data-testid={`agent-off-${agent.id}`}>
            {t("agents.badge.off")}
          </Badge>
        )}
        {missing.length > 0 && (
          <Badge variant="destructive" data-testid={`agent-missing-${agent.id}`}>
            {t("agents.skillsMissing", { names: missing.join(", ") })}
          </Badge>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        {[agent.plugin, modelLabel(agent, t), agent.effort || t("agents.effortDefault"), agent.focus].filter((p) => p !== "").join(" · ")}
        {!custom && defaultsName !== "" ? ` · ${t("agents.fromDefault", { name: defaultsName })}` : ""}
      </p>
      {(agent.mcpServers?.length ?? 0) > 0 && (
        <p className="text-xs text-muted-foreground" data-testid={`agent-mcp-${agent.id}`}>
          {t("mcp.agent.row", { servers: (agent.mcpServers ?? []).join(", ") })}
        </p>
      )}
      {canEdit && (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button asChild size="sm" variant="outline">
            <Link href={`/projects/${encodeURIComponent(projectId)}?tab=agents&agent=${encodeURIComponent(agent.id)}`} data-testid={`agent-edit-${agent.id}`}>
              {t("agents.edit")}
            </Link>
          </Button>
          <ActionButton action={arrangeAgentAction} fields={{ ...arrange, direction: "up" }} label="↑" testId={`agent-up-${agent.id}`} disabled={index === 0} />
          <ActionButton action={arrangeAgentAction} fields={{ ...arrange, direction: "down" }} label="↓" testId={`agent-down-${agent.id}`} disabled={index === count - 1} />
          <ActionButton action={arrangeAgentAction} fields={{ ...arrange, enabled: String(!agent.enabled) }} label={agent.enabled ? t("agents.disable") : t("agents.enable")} testId={`agent-toggle-${agent.id}`} />
          <ActionButton action={deleteAgentAction} fields={base} label={t("agents.delete")} testId={`agent-delete-${agent.id}`} variant="destructive" />
        </div>
      )}
    </li>
  );
}

function RoleCard({ projectId, group, view, canEdit }: { projectId: string; group: RoleGroup; view: AgentsView; canEdit: boolean }) {
  const t = useT();
  const defaultsName = view.defaults[group.role]?.name ?? "";
  return (
    <Card data-testid={`role-card-${group.role}`}>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>{t(`agents.role.${group.role}.title`)}</CardTitle>
          <Badge variant="outline" data-testid={`role-kind-${group.role}`}>
            {t(`agents.group.${group.kind}`)}
          </Badge>
          {group.required && <Badge variant="warning">{t("agents.required")}</Badge>}
        </div>
        <CardDescription>{t(`agents.role.${group.role}.hint`)}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {group.agents.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid={`role-empty-${group.role}`}>
            {t("agents.roleEmpty")}
          </p>
        ) : (
          <ol className="space-y-2" data-testid={`role-list-${group.role}`}>
            {group.agents.map((agent, i) => (
              <AgentRow key={agent.id} projectId={projectId} agent={agent} index={i} count={group.agents.length} canEdit={canEdit} defaultsName={defaultsName} version={view.version} />
            ))}
          </ol>
        )}
        {canEdit && (
          <Button asChild size="sm" variant="outline">
            <Link href={`/projects/${encodeURIComponent(projectId)}?tab=agents&agent=new&role=${group.role}`} data-testid={`agent-add-${group.role}`}>
              {t("agents.add")}
            </Link>
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

/** „Agent aus Projekt X kopieren“: unabhängige Kopie ohne Verknüpfung */
function CopyForm({ projectId, options }: { projectId: string; options: CopyOption[] }) {
  const t = useT();
  const [state, run, pending] = useActionState(copyAgentAction, undefined);
  if (options.length === 0) return null;
  return (
    <form action={run} className="flex flex-wrap items-center gap-2" data-testid="agent-copy-form">
      <input type="hidden" name="projectId" value={projectId} />
      <label htmlFor="agent-copy-source" className="text-sm font-medium">
        {t("agents.copy.label")}
      </label>
      <NativeSelect id="agent-copy-source" name="source" className="w-auto" defaultValue="">
        <option value="" disabled>
          {t("agents.copy.choose")}
        </option>
        {options.map((o) => (
          <option key={`${o.projectId}/${o.agentId}`} value={`${o.projectId}/${o.agentId}`}>
            {t("agents.copy.option", { project: o.projectName, agent: o.agentName, role: t(`agents.role.${o.role}.title`) })}
          </option>
        ))}
      </NativeSelect>
      <Button type="submit" size="sm" variant="outline" disabled={pending} data-testid="agent-copy-submit">
        {t("agents.copy.submit")}
      </Button>
      <FormFeedback state={state} />
    </form>
  );
}

/**
 * Reiter „Agenten“ des Projekts (Entscheidung 0036, Baustein B): Rollen-Karten mit der Liste der Agenten, Kennzeichen
 * angepasst/Standard/aus, Reihenfolge, an/aus, + Agent und Kopieren aus einem anderen Projekt. Ohne das Recht `configureAgents`
 * nur Anzeige (der Server prüft trotzdem).
 */
export function AgentsBoard({ projectId, view, copyOptions = [] }: { projectId: string; view: AgentsView; copyOptions?: CopyOption[] }) {
  const t = useT();
  const canEdit = useCan("configureAgents");
  const groups = roleGroups(view.agents);
  return (
    <div className="space-y-4" data-testid="agents-board">
      <p className="text-sm text-muted-foreground">{t("agents.intro")}</p>
      {view.inherited && (
        <Alert variant="default" data-testid="agents-inherited">
          {t("agents.inherited")}
        </Alert>
      )}
      {view.problems.length > 0 && (
        <Alert variant="warning" data-testid="agents-problems">
          <ul className="list-disc pl-4">
            {view.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Alert>
      )}
      {canEdit && <CopyForm projectId={projectId} options={copyOptions} />}
      <div className="grid gap-4 lg:grid-cols-2">
        {groups.map((group) => (
          <RoleCard key={group.role} projectId={projectId} group={group} view={view} canEdit={canEdit} />
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        <Link href="/admin/agents" className="underline" data-testid="agents-defaults-link">
          {t("agents.defaultsLink")}
        </Link>
      </p>
    </div>
  );
}
