import Link from "next/link";
import type { ReactNode } from "react";
import { getT } from "@/i18n/server";
import { JobRuntime } from "@/components/job-runtime";
import { groupNeedsYou, hiddenCount, kindBoardHref, queueHref, taskHref, ticketOf } from "@/lib/cockpit";
import { waitReasonText } from "@/lib/wait-reason";
import { tOr } from "@/i18n/translate";
import { runModelsLabel } from "@/lib/model-label";
import type { CockpitSection, CockpitTaskRef, CockpitView } from "@/lib/types";

type Names = ReadonlyMap<string, string>;

function Panel({ id, title, total, children, footer }: { id: string; title: string; total: number; children: ReactNode; footer?: ReactNode }) {
  return (
    <section className="space-y-2 rounded-lg border bg-card p-3 text-card-foreground shadow-sm" aria-label={title} data-testid={`cockpit-${id}`}>
      <h2 className="flex items-center gap-2 text-sm font-semibold">
        <span>{title}</span>
        <span className="ml-auto text-xs font-normal text-muted-foreground" data-testid={`cockpit-${id}-count`}>
          {total}
        </span>
      </h2>
      {children}
      {footer}
    </section>
  );
}

function Empty({ id, text }: { id: string; text: string }) {
  return (
    <p className="text-sm text-muted-foreground" data-testid={`cockpit-${id}-empty`}>
      {text}
    </p>
  );
}

function TaskLine({ task, names, children }: { task: CockpitTaskRef; names: Names; children?: ReactNode }) {
  const ticket = ticketOf(task);
  return (
    <li className="space-y-0.5 text-sm" data-testid="cockpit-item" data-task={task.taskId}>
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {ticket && <span className="font-mono">{ticket}</span>}
        <span className="min-w-0 truncate">{names.get(task.projectId) ?? ""}</span>
      </div>
      <Link href={taskHref(task.taskId)} className="line-clamp-2 font-medium underline-offset-2 hover:underline">
        {task.title}
      </Link>
      {children}
    </li>
  );
}

function More({ section, href, label }: { section: CockpitSection<unknown>; href: string; label: (count: number) => string }) {
  const hidden = hiddenCount(section);
  if (hidden === 0) return null;
  return (
    <Link href={href} className="block text-xs underline text-muted-foreground" data-testid="cockpit-more">
      {label(hidden)}
    </Link>
  );
}

/** Die vier Listen des Cockpits: Braucht dich, Läuft, Als Nächstes, Zuletzt gemergt (24 h). */
export async function CockpitSections({ view, names, projectId }: { view: CockpitView; names: Names; projectId?: string }) {
  const ctx = await getT();
  const { t, format } = ctx;
  const now = new Date(view.generatedAt);
  const groups = groupNeedsYou(view.needsYou.items);
  const titleOf = (id: string): string | undefined => [...view.next.items, ...view.running.items].find((i) => i.taskId === id)?.title;
  const moreText = (count: number): string => t("cockpit.more", { count });

  return (
    <div className="grid gap-3 lg:grid-cols-2" data-testid="cockpit-sections">
      <Panel id="needs-you" title={t("cockpit.needsYou.title")} total={view.needsYou.total}>
        {groups.length === 0 ? (
          <Empty id="needs-you" text={t("cockpit.needsYou.empty")} />
        ) : (
          groups.map((g) => (
            <div key={g.kind} className="space-y-1.5" data-testid={`needs-${g.kind}`}>
              <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-amber-800">
                <span>{t(`cockpit.needsYou.${g.kind}`)}</span>
                <Link href={kindBoardHref(g.kind, projectId)} className="ml-auto font-normal normal-case underline">
                  {t("cockpit.needsYou.inBoard")}
                </Link>
              </h3>
              <ul className="space-y-2">
                {g.items.map((item) => (
                  <TaskLine key={item.taskId} task={item} names={names}>
                    <p className="text-xs text-muted-foreground">
                      {item.kind === "question" && t("cockpit.needsYou.questions", { count: item.openQuestions ?? 0 })}
                      {item.kind === "merge" && item.pullRequest && (
                        <a href={item.pullRequest.url} className="underline" target="_blank" rel="noreferrer">
                          PR #{item.pullRequest.number}
                        </a>
                      )}
                      {item.kind === "merge" && item.autoMerge && <span title={item.autoMerge.text}> · {item.autoMerge.text}</span>}
                      {item.kind === "abandoned" && t("cockpit.needsYou.abandonedHint")}
                      {" · "}
                      {format.relative(item.since, now)}
                    </p>
                  </TaskLine>
                ))}
              </ul>
            </div>
          ))
        )}
        <More section={view.needsYou} href={projectId ? `/board?project=${projectId}` : "/board"} label={moreText} />
      </Panel>

      <Panel id="running" title={t("cockpit.running.title")} total={view.running.total}>
        {view.running.items.length === 0 ? (
          <Empty id="running" text={t("cockpit.running.empty")} />
        ) : (
          <ul className="space-y-2">
            {view.running.items.map((item) => (
              <TaskLine key={item.taskId} task={item} names={names}>
                <p className="text-xs text-muted-foreground" data-testid="cockpit-run-note">
                  {item.stage ? tOr(t, `phase.${item.stage}`, item.stage) : t("cockpit.running.stageUnknown")}
                  {item.agent && ` · ${item.agent}`}
                  <span data-testid="cockpit-run-model">{` · ${runModelsLabel(item.models) ?? t("cockpit.running.modelUnknown")}`}</span>
                  {item.startedAt && (
                    <>
                      {" · "}
                      <JobRuntime startedAt={item.startedAt} />
                    </>
                  )}
                </p>
              </TaskLine>
            ))}
          </ul>
        )}
        <More section={view.running} href={queueHref()} label={moreText} />
      </Panel>

      <Panel id="next" title={t("cockpit.next.title")} total={view.next.total}>
        {view.next.items.length === 0 ? (
          <Empty id="next" text={t("cockpit.next.empty")} />
        ) : (
          <ol className="space-y-2">
            {view.next.items.map((item) => (
              <TaskLine key={item.taskId} task={item} names={names}>
                <p className={`text-xs ${item.waitReason ? "text-amber-700" : "text-muted-foreground"}`} data-testid="cockpit-reason" data-code={item.waitReason?.code}>
                  {item.waitReason ? waitReasonText(ctx, item.waitReason, titleOf) : t("queue.startable")}
                </p>
              </TaskLine>
            ))}
          </ol>
        )}
        <More section={view.next} href={queueHref()} label={moreText} />
        <Link href={queueHref()} className="block text-xs underline text-muted-foreground">
          {t("cockpit.next.toQueue")}
        </Link>
      </Panel>

      <Panel id="merged" title={t("cockpit.merged.title")} total={view.recentlyMerged.total}>
        {view.recentlyMerged.items.length === 0 ? (
          <Empty id="merged" text={t("cockpit.merged.empty")} />
        ) : (
          <ul className="space-y-2">
            {view.recentlyMerged.items.map((item) => (
              <TaskLine key={item.taskId} task={item} names={names}>
                <p className="text-xs text-muted-foreground">
                  {item.pullRequest && `PR #${item.pullRequest.number} · `}
                  {format.relative(item.mergedAt, now)}
                </p>
              </TaskLine>
            ))}
          </ul>
        )}
        <More section={view.recentlyMerged} href="/tasks?status=done" label={moreText} />
      </Panel>
    </div>
  );
}
