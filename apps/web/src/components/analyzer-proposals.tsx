"use client";

import Link from "next/link";
import { useActionState } from "react";
import { analyzeAction, proposalAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { FormFeedback } from "@/components/form-feedback";
import { PlanEvidence, type PlanEvidenceMap } from "@/components/plan-evidence";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useT } from "@/i18n/provider";
import type { ProposalView, ProposalsOverview } from "@/lib/types";

/**
 * Vorschlagsliste des Analyse-Laufs (Entscheidung 0043, Baustein C): Knopf „Analyse starten“ (nur bei eingeschalteter Einstellung und mit
 * Recht), Vorschläge mit Titel, Text, Priorität und zitierten Nachweisen, „Bestätigen“ und „Verwerfen“. Titel, Text und Nachweise sind
 * Fremdtext des Agents: sie stehen nur als React-Text, nie als HTML. Ohne Einstellung und ohne Vorschläge erscheint nichts.
 */
export function AnalyzerProposals({ projectId, overview }: { projectId: string; overview: ProposalsOverview }) {
  const t = useT();
  const mayStart = useCan("analyzeProject");
  const [started, start, starting] = useActionState(analyzeAction, undefined);
  const shown = overview.proposals.filter((p) => p.status !== "dismissed");
  if (!overview.enabled && shown.length === 0) return null;
  const evidence: PlanEvidenceMap = Object.fromEntries(overview.evidence.map((e) => [e.id, e]));
  return (
    <Card data-testid="analyzer-proposals">
      <CardHeader>
        <CardTitle>{t("analyzer.title")}</CardTitle>
        <CardDescription>{t("analyzer.description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {overview.enabled && mayStart && (
          <form action={start} className="flex items-center gap-3" data-testid="analyzer-start-form">
            <input type="hidden" name="projectId" value={projectId} />
            <Button type="submit" disabled={starting || overview.running} data-testid="analyzer-start">
              {t("analyzer.start")}
            </Button>
            {overview.running && (
              <span className="text-sm text-muted-foreground" data-testid="analyzer-running">
                {t("analyzer.running")}
              </span>
            )}
          </form>
        )}
        <FormFeedback state={started} />
        {shown.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="analyzer-none">
            {t("analyzer.none")}
          </p>
        ) : (
          <>
            <p className="text-xs text-muted-foreground">{t("analyzer.foreign")}</p>
            <ul className="space-y-3">
              {shown.map((p) => (
                <ProposalItem key={p.id} projectId={projectId} proposal={p} evidence={evidence} />
              ))}
            </ul>
          </>
        )}
      </CardContent>
    </Card>
  );
}

function ProposalItem({ projectId, proposal, evidence }: { projectId: string; proposal: ProposalView; evidence: PlanEvidenceMap }) {
  const t = useT();
  const may = useCan("decideProposal");
  const [state, act, acting] = useActionState(proposalAction, undefined);
  return (
    <li className="min-w-0 space-y-2 rounded-lg border p-3" data-testid="analyzer-proposal" data-status={proposal.status}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 whitespace-pre-wrap break-words text-sm font-medium" data-testid="analyzer-proposal-title">
          {proposal.title}
        </p>
        <Badge variant="outline">{t(`analyzer.status.${proposal.status}`)}</Badge>
        <span className="text-xs text-muted-foreground">{t("analyzer.priority", { priority: proposal.priority })}</span>
      </div>
      {proposal.body !== "" && (
        <p className="whitespace-pre-wrap break-words text-sm" data-testid="analyzer-proposal-body">
          {proposal.body}
        </p>
      )}
      <PlanEvidence ids={proposal.evidenceIds} evidence={evidence} scope={proposal.id} />
      {proposal.status === "confirmed" && proposal.taskId !== undefined && (
        <Link href={`/tasks/${encodeURIComponent(proposal.taskId)}`} className="text-sm underline" data-testid="analyzer-proposal-task">
          {t("analyzer.taskLink")}
        </Link>
      )}
      {proposal.status === "proposed" && may && (
        <form action={act} className="flex gap-2" data-testid="analyzer-proposal-form">
          <input type="hidden" name="projectId" value={projectId} />
          <input type="hidden" name="proposalId" value={proposal.id} />
          <Button type="submit" name="action" value="confirm" disabled={acting} data-testid="analyzer-confirm">
            {t("analyzer.confirm")}
          </Button>
          <Button type="submit" name="action" value="dismiss" variant="outline" disabled={acting} data-testid="analyzer-dismiss">
            {t("analyzer.dismiss")}
          </Button>
        </form>
      )}
      <FormFeedback state={state} />
    </li>
  );
}
