"use client";

import { useMemo } from "react";
import { Badge } from "@/components/ui/badge";
import { useT } from "@/i18n/provider";
import { MAX_RENDER_LINES, parseDiff, placeFindings, type DiffLine } from "@/lib/changes";
import { scopeLabel, severityLabel } from "@/lib/review";
import type { ChangesFile, ChangesFinding } from "@/lib/types";
import { cn } from "@/lib/utils";

const LINE_CLASS: Record<DiffLine["kind"], string> = {
  hunk: "bg-muted text-muted-foreground",
  add: "bg-green-500/10",
  del: "bg-red-500/10",
  ctx: "",
  note: "text-muted-foreground italic",
};
const MARK: Record<DiffLine["kind"], string> = { hunk: "", add: "+", del: "-", ctx: " ", note: "" };

/** Ein Befund des Review-Agenten: Schwere, Schwerpunkt, Text. Nur Text, nie HTML. */
export function FindingNote({ finding }: { finding: ChangesFinding }) {
  const t = useT();
  return (
    <div className="flex flex-wrap items-start gap-2 border-l-2 border-primary bg-background px-3 py-1.5 text-sm" data-testid="diff-finding" data-severity={finding.severity}>
      <Badge variant={finding.severity === "important" ? "destructive" : "outline"}>{severityLabel(finding.severity, t)}</Badge>
      {finding.scope !== undefined && <Badge variant="secondary">{scopeLabel(finding.scope, t)}</Badge>}
      {finding.stale && <Badge variant="outline">{t("changes.stale")}</Badge>}
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{finding.reason}</span>
    </div>
  );
}

/** Diff einer Datei (unified) mit Zeilennummern; Befunde stehen unter der Zeile, auf die sie sich beziehen. Zeilen sind Text, nie HTML. */
export function DiffView({ file }: { file: ChangesFile }) {
  const t = useT();
  const parsed = useMemo(() => (file.patch === undefined ? undefined : parseDiff(file.patch)), [file.patch]);
  const placed = useMemo(() => placeFindings(parsed?.lines ?? [], file.findings), [parsed, file.findings]);
  return (
    <div className="space-y-2" data-testid="diff-view">
      {file.previousPath !== undefined && <p className="text-xs text-muted-foreground">{t("changes.renamedFrom", { path: file.previousPath })}</p>}
      {file.binary === true && <p className="text-sm text-muted-foreground">{t("changes.binary")}</p>}
      {file.patch === undefined && file.binary !== true && <p className="text-sm text-muted-foreground" data-testid="diff-missing">{file.truncated === true ? t("changes.fileTooLarge") : t("changes.noPatch")}</p>}
      {placed.fileLevel.map((f, i) => (
        <FindingNote key={`file-${i}`} finding={f} />
      ))}
      {placed.outside.length > 0 && (
        <div className="space-y-1" data-testid="diff-outside">
          <p className="text-xs text-muted-foreground">{t("changes.outside")}</p>
          {placed.outside.map((f, i) => (
            <div key={i} className="space-y-0.5">
              {f.line !== undefined && <code className="text-xs">{t("changes.line", { line: f.line })}</code>}
              <FindingNote finding={f} />
            </div>
          ))}
        </div>
      )}
      {parsed !== undefined && (
        <div className="overflow-x-auto rounded-md border font-mono text-xs leading-5">
          <table className="w-full border-collapse">
            <tbody>
              {parsed.lines.map((line, i) => (
                <DiffRow key={i} line={line} findings={placed.byLine.get(i)} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {parsed?.cut === true && <p className="text-sm text-muted-foreground" data-testid="diff-cut">{t("changes.cutLines", { count: MAX_RENDER_LINES })}</p>}
      {file.truncated === true && file.patch !== undefined && <p className="text-sm text-muted-foreground" data-testid="diff-truncated">{t("changes.fileCut")}</p>}
    </div>
  );
}

function DiffRow({ line, findings }: { line: DiffLine; findings: readonly ChangesFinding[] | undefined }) {
  return (
    <>
      <tr className={cn(LINE_CLASS[line.kind])} data-testid="diff-line" data-kind={line.kind}>
        <td className="w-10 select-none px-2 text-right text-muted-foreground">{line.oldNo ?? ""}</td>
        <td className="w-10 select-none px-2 text-right text-muted-foreground">{line.newNo ?? ""}</td>
        <td className="whitespace-pre px-2">
          <span className="select-none">{MARK[line.kind]}</span>
          {line.text}
        </td>
      </tr>
      {findings !== undefined && (
        <tr>
          <td colSpan={3} className="space-y-1 p-1 font-sans">
            {findings.map((f, i) => (
              <FindingNote key={i} finding={f} />
            ))}
          </td>
        </tr>
      )}
    </>
  );
}
