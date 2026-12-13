import type { I18nCtx } from "@/i18n/ctx";
import { tOr } from "@/i18n/translate";
import type { WaitReason } from "./types";

/** Aufgabentitel zu einer Kennung, wenn die Aufgabe bekannt ist (sonst die Kennung) */
export type TitleOf = (taskId: string) => string | undefined;

const shortId = (id: string): string => (id.length > 8 ? id.slice(0, 8) : id);

/** Text zu Code und Parametern des Servers (`waitReason`); der Server liefert keine Texte. */
export function waitReasonText({ t, format }: I18nCtx, reason: WaitReason, titleOf: TitleOf = () => undefined): string {
  switch (reason.code) {
    case "paused-project":
    case "paused-task":
    case "paused-system":
    case "no-worker":
    case "variants-review":
      return t(`queue.reason.${reason.code}`);
    case "outside-hours":
      return reason.params.next === undefined
        ? t(`queue.reason.outside-hours-${reason.params.scope}`)
        : t(`queue.reason.outside-hours-${reason.params.scope}-next`, { next: format.dateTime(reason.params.next) });
    case "planner-variants":
      return t("queue.reason.planner-variants", { number: reason.params.number, of: reason.params.of });
    case "worker-not-assigned":
      return t("queue.reason.worker-not-assigned", { workers: reason.params.allowed.join(", ") });
    case "project-limit":
      return t("queue.reason.project-limit", { running: reason.params.running, max: reason.params.max });
    case "agent-limit":
      return reason.params.until === undefined ? t("queue.reason.agent-limit") : t("queue.reason.agent-limit-until", { until: format.dateTime(reason.params.until) });
    case "dependency-open":
      return t("queue.reason.dependency-open", { dependencies: reason.params.dependencies.map((d) => (d.title !== "" ? d.title : shortId(d.id))).join(", ") });
    case "external-blocker":
      return t("queue.reason.external-blocker", { blockers: reason.params.blockers.join(", ") });
    case "slots-busy": {
      const workers = reason.params.workers.map((w) => {
        const busy = w.busyWith.map((j) => `${tOr(t, `queue.kind.${j.kind}`, j.kind)} ${titleOf(j.taskId) ?? shortId(j.taskId)}${j.prWork === true ? ` (${t("queue.prWork")})` : ""}`).join(", ");
        return busy === "" ? w.workerId : `${w.workerId} (${busy})`;
      });
      const text = t("queue.reason.slots-busy", { workers: workers.join("; ") });
      return reason.params.reserved === undefined ? text : `${text} ${t("queue.reason.slots-reserved", { reserved: reason.params.reserved })}`;
    }
    case "behind-priority": {
      const ahead = reason.params.ahead.map((a) => `${a.title !== "" ? a.title : shortId(a.taskId)} (${a.prWork ? t("queue.prWork") : t("queue.priority", { priority: a.priority })})`).join(", ");
      const more = reason.params.count - reason.params.ahead.length;
      return t("queue.reason.behind-priority", { count: reason.params.count, ahead: more > 0 ? `${ahead} …` : ahead });
    }
    default:
      // Code eines neueren Servers: nicht raten, nur den Code nennen
      return tOr(t, `queue.reason.${(reason as { code: string }).code}`, t("queue.reason.unknown", { code: (reason as { code: string }).code }));
  }
}
