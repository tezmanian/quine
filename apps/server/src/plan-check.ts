import { z } from "zod";
import type { Plan } from "@quine/plugin-sdk";
import { redactTokenPatterns } from "./agents.js";
import { neutralize } from "./ticket-comment.js";

/**
 * Plan-Abgleich vor dem Push (`build.planCheck`): Der Worker meldet je Planschritt (`S1…`) und je Plan-Test (`T1…`), ob er erledigt
 * oder begründet ausgelassen wurde, und die Lücken, die nach dem zweiten Durchgang blieben. Die Liste ist Text eines Agenten, der
 * fremden Text gelesen hat: Der Server maskiert Secrets, entschärft und kürzt sie, bevor sie in PR-Text, Zustand oder Review-Claim gehen.
 */

export const PLAN_CHECK_MAX_ITEMS = 100;
const MAX_ITEM = 20;
const MAX_WHERE = 20;
const MAX_PATH = 300;
const MAX_REASON = 500;
const MAX_GAP = 300;

export const planCheckItemSchema = z
  .object({
    item: z.string().min(1).max(MAX_ITEM),
    status: z.enum(["done", "skipped"]),
    where: z.array(z.string().max(MAX_PATH)).max(MAX_WHERE).optional(),
    reason: z.string().max(MAX_REASON).optional(),
  })
  .strict();

export const planCheckSchema = z
  .object({
    items: z.array(planCheckItemSchema).max(PLAN_CHECK_MAX_ITEMS),
    gaps: z.array(z.string().max(MAX_GAP)).max(PLAN_CHECK_MAX_ITEMS),
  })
  .strict();
export type PlanCheck = z.infer<typeof planCheckSchema>;

/** Entschärfte Fassung für PR-Text, Zustand und Review-Claim: Text des Plans neben der Kennung */
export const planCheckViewSchema = z.object({
  items: z.array(
    z.object({
      item: z.string(),
      text: z.string(),
      status: z.enum(["done", "skipped"]),
      where: z.array(z.string()).optional(),
      reason: z.string().optional(),
    }),
  ),
  gaps: z.array(z.string()),
});
export type PlanCheckView = z.infer<typeof planCheckViewSchema>;

const MAX_TEXT = 200;

/** Eine Zeile: Secrets maskiert, Zeilenumbrüche entfernt, entschärft, gekürzt */
function clean(text: string, max: number): string {
  const line = redactTokenPatterns(text).replace(/\s+/g, " ").trim();
  return neutralize(line).slice(0, max);
}

/** Wortlaut des Plans zu einer Kennung (`S1` = erster Schritt, `T1` = erster Test); leer, wenn die Kennung nicht passt */
export function planItemText(plan: Pick<Plan, "steps" | "tests"> | undefined, item: string): string {
  const m = /^([ST])([1-9]\d*)$/.exec(item);
  if (!m || !plan) return "";
  const list = m[1] === "S" ? plan.steps : plan.tests;
  return list[Number(m[2]) - 1] ?? "";
}

/** Entschärfte, gekürzte Ansicht der Liste (reine Funktion) */
export function planCheckView(check: PlanCheck, plan: Pick<Plan, "steps" | "tests"> | undefined): PlanCheckView {
  return {
    items: check.items.slice(0, PLAN_CHECK_MAX_ITEMS).map((i) => ({
      item: clean(i.item, MAX_ITEM),
      text: clean(planItemText(plan, i.item), MAX_TEXT),
      status: i.status,
      ...(i.where && i.where.length > 0 ? { where: i.where.slice(0, MAX_WHERE).map((w) => clean(w, MAX_PATH)).filter((w) => w !== "") } : {}),
      ...(i.reason !== undefined && i.reason.trim() !== "" ? { reason: clean(i.reason, MAX_REASON) } : {}),
    })),
    gaps: check.gaps.slice(0, PLAN_CHECK_MAX_ITEMS).map((g) => clean(g, MAX_GAP)).filter((g) => g !== ""),
  };
}

/** Abschnitt „Plan-Abgleich“ für den Text des Pull Requests */
export function planCheckSection(view: PlanCheckView): string {
  const lines = ["## Plan-Abgleich", ""];
  if (view.items.length === 0) lines.push("Keine Liste des Agenten.");
  for (const i of view.items) {
    const text = i.text === "" ? "" : ` ${i.text}`;
    const where = i.where && i.where.length > 0 ? ` (${i.where.map((w) => `\`${w.replace(/`/g, "'")}\``).join(", ")})` : "";
    const reason = i.reason ? ` – ${i.reason}` : "";
    lines.push(`- ${i.status === "done" ? "erledigt" : "ausgelassen"} **${i.item.replace(/\*/g, "")}**${text}${where}${reason}`);
  }
  if (view.gaps.length > 0) lines.push("", "Offene Lücken:", ...view.gaps.map((g) => `- ${g}`));
  else lines.push("", "Keine offenen Lücken.");
  return lines.join("\n");
}
