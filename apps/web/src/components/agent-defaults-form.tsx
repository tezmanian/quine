"use client";

import { AgentForm } from "@/components/agent-form";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useT } from "@/i18n/provider";
import { ROLE_ORDER } from "@/lib/agents";
import type { AgentDefaultsView, AgentFields, AgentRoleId, PluginCapabilities } from "@/lib/types";

type AgentDefaultsViewLast = NonNullable<AgentDefaultsView["lastModels"]>;

/**
 * Seite „Agenten-Standards“ (Entscheidung 0036): je Rolle eine Karte mit allen Feldern, ohne Vererbung. Die Standards gelten in jedem
 * Projekt, das ein Feld nicht überschreibt; `inheriting` nennt, wie viele Projekte gar keine eigene Liste haben.
 */
export function AgentDefaultsForm({ defaults, pluginNames, capabilities, inheriting, version, lastModels }: { lastModels?: AgentDefaultsViewLast | undefined; defaults: Record<AgentRoleId, AgentFields>; pluginNames: string[]; capabilities: Record<string, PluginCapabilities | undefined>; inheriting?: number | undefined; version?: string | undefined }) {
  const t = useT();
  return (
    <div className="grid gap-4 lg:grid-cols-2" data-testid="agent-defaults">
      {ROLE_ORDER.map((role) => (
        <Card key={role} data-testid={`defaults-card-${role}`}>
          <CardHeader>
            <CardTitle>{t(`agents.role.${role}.title`)}</CardTitle>
            <CardDescription>{t(`agents.role.${role}.hint`)}</CardDescription>
          </CardHeader>
          <CardContent>
            <AgentForm mode="defaults" role={role} defaults={defaults[role]} initial={defaults[role]} pluginNames={pluginNames} capabilities={capabilities} otherActive={0} version={version} lastModel={lastModels?.[role]?.model} {...(inheriting !== undefined ? { inheriting } : {})} />
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
