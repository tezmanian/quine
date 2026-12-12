"use client";

import { useActionState } from "react";
import { answerQuestionsAction, clarificationAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { FormFeedback } from "@/components/form-feedback";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/input";
import { useFormat, useT } from "@/i18n/provider";
import type { ClarificationAnswer, ClarificationQuestion, ClarificationView } from "@/lib/types";

/** Automatische Antwort (Modus auto): Sicherheit, Begründung und Quellen; alles als reiner Text. */
function AutoDetails({ answer, label }: { answer: ClarificationAnswer; label: string }) {
  const t = useT();
  const auto = answer.auto;
  if (!auto) return null;
  return (
    <div className="space-y-0.5 text-xs" data-testid="clarification-auto">
      <p className="whitespace-pre-wrap break-words">{t(label, { text: answer.text, confidence: auto.confidence })}</p>
      {auto.reason !== "" && <p className="whitespace-pre-wrap break-words text-muted-foreground">{t("clarification.autoReason", { text: auto.reason })}</p>}
      <p className="break-words text-muted-foreground">{t("clarification.autoSources", { list: auto.sources.length === 0 ? t("clarification.autoNoSources") : auto.sources.join(", ") })}</p>
    </div>
  );
}

/** Antwortmöglichkeiten, Annahme und Hinweis zu einer Frage; alles Fremde steht als reiner Text, nie als HTML. */
function QuestionInfo({ question }: { question: ClarificationQuestion }) {
  const t = useT();
  return (
    <ul className="space-y-0.5 text-xs text-muted-foreground">
      {question.options.length > 0 && <li>{t("clarification.options", { list: question.options.join(" | ") })}</li>}
      <li>{t("clarification.assumption", { text: question.assumption === "" ? t("clarification.noAssumption") : question.assumption })}</li>
      {question.requiresHuman && <li className="text-amber-800">{t("clarification.requiresHuman")}</li>}
    </ul>
  );
}

/** Die offene Runde: Fragen mit Antwortfeld (nur für Berechtigte), „Mit Annahmen weiter“ und „Abbrechen“. */
function OpenRound({ taskId, view }: { taskId: string; view: ClarificationView }) {
  const t = useT();
  const format = useFormat();
  // Rolle (useCan) und canAnswer des Servers; beides nur Anzeige, durchgesetzt wird serverseitig
  const can = useCan("answerQuestions") && view.canAnswer !== false;
  const [answerState, answer, answering] = useActionState(answerQuestionsAction, undefined);
  const [state, act, acting] = useActionState(clarificationAction, undefined);
  const round = view.round;
  if (!round) return null;
  // Modus auto: Fragen, die der Beantworter sicher genug beantwortet hat, brauchen kein Antwortfeld; Vorschläge darunter schon
  const current = view.history.find((h) => h.round === round.n);
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">{t("clarification.round", { n: round.n, max: view.maxRounds })}</p>
      <p className="text-sm">{t("clarification.intro")}</p>
      {round.remindedAt && <p className="text-xs text-muted-foreground">{t("clarification.reminded", { at: format.dateTime(round.remindedAt) })}</p>}
      <form action={answer} className="space-y-4" data-testid="clarification-form">
        <input type="hidden" name="taskId" value={taskId} />
        <ol className="space-y-4">
          {round.questions.map((q) => {
            const auto = current?.answers.find((a) => a.number === q.number && a.auto !== undefined);
            const suggestion = round.suggestions?.find((a) => a.number === q.number);
            return (
            <li key={q.number} className="space-y-1.5" data-testid="clarification-question">
              <p className="whitespace-pre-wrap break-words text-sm font-medium">
                {q.number}. {q.text}
              </p>
              <QuestionInfo question={q} />
              {auto && <AutoDetails answer={auto} label="clarification.autoAnswered" />}
              {suggestion && <AutoDetails answer={suggestion} label="clarification.autoSuggestion" />}
              {can && !auto && (
                <>
                  <Label htmlFor={`answer-${q.number}`} className="sr-only">
                    {t("clarification.answerLabel", { number: q.number })}
                  </Label>
                  <Textarea id={`answer-${q.number}`} name={`answer-${q.number}`} maxLength={2000} data-testid={`clarification-answer-${q.number}`} />
                </>
              )}
            </li>
            );
          })}
        </ol>
        {can ? (
          <div className="space-y-2">
            <Label htmlFor="answer-free">{t("clarification.freeLabel")}</Label>
            <Textarea id="answer-free" name="answer-free" maxLength={2000} data-testid="clarification-answer-free" />
            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" disabled={answering} data-testid="clarification-send">
                {t("clarification.send")}
              </Button>
            </div>
            <FormFeedback state={answerState} />
          </div>
        ) : (
          <p className="text-sm text-muted-foreground" data-testid="clarification-no-permission">
            {t("clarification.readOnly")}
          </p>
        )}
      </form>
      {can && (
        <div className="flex flex-wrap items-center gap-3">
          {(["proceed", "abort"] as const).map((action) => (
            <form key={action} action={act}>
              <input type="hidden" name="taskId" value={taskId} />
              <input type="hidden" name="action" value={action} />
              <Button type="submit" variant="outline" disabled={acting} data-testid={`clarification-${action}`}>
                {t(`clarification.${action}`)}
              </Button>
            </form>
          ))}
          <FormFeedback state={state} />
        </div>
      )}
    </div>
  );
}

/** Verlauf der Klärung: je Runde Fragen, Antworten und Annahmen (nur Antworten Berechtigter sind überhaupt gespeichert). */
function History({ view }: { view: ClarificationView }) {
  const t = useT();
  const format = useFormat();
  const rounds = view.history.filter((r) => r.resolution !== "open" || !view.open);
  if (rounds.length === 0) return null;
  return (
    <section className="space-y-2" aria-label={t("clarification.history")} data-testid="clarification-history">
      <h3 className="text-sm font-semibold">{t("clarification.history")}</h3>
      {rounds.map((r) => (
        <div key={r.round} className="space-y-2 rounded-md border p-3 text-sm" data-testid="clarification-round">
          <p className="text-xs text-muted-foreground">
            {t("clarification.historyRound", { n: r.round })} · {format.dateTime(r.askedAt)} · {t(`clarification.resolution_${r.resolution}`)}
          </p>
          <ol className="space-y-2">
            {r.questions.map((q) => {
              const a = r.answers.find((x) => x.number === q.number);
              return (
                <li key={q.number} className="space-y-0.5">
                  <p className="whitespace-pre-wrap break-words">
                    {q.number}. {q.text}
                  </p>
                  <p className="whitespace-pre-wrap break-words text-muted-foreground">{a ? t("clarification.answerText", { text: a.text }) : t("clarification.answerAssumed")}</p>
                  {a?.auto && <AutoDetails answer={{ ...a, text: "" }} label="clarification.autoConfidence" />}
                </li>
              );
            })}
          </ol>
          {r.answers
            .filter((a) => a.number === null)
            .map((a, i) => (
              <p key={i} className="whitespace-pre-wrap break-words text-muted-foreground">
                {t("clarification.freeAnswer", { text: a.text })}
              </p>
            ))}
        </div>
      ))}
    </section>
  );
}

/**
 * Aufgabenseite (Entscheidung 0034): Fragen mit Antwortfeld, solange die Aufgabe in „Rückfrage“ ist, darunter der Verlauf der
 * Klärung. Das Antwortfeld sieht nur, wer `answerQuestions` darf; der Server prüft trotzdem jede Anfrage. Live-Update über `LiveRefresh`.
 */
export function ClarificationPanel({ taskId, view, status }: { taskId: string; view: ClarificationView; status: string }) {
  const t = useT();
  const open = view.open && status === "waiting-for-info";
  return (
    <section className="space-y-4 rounded-lg border p-4" aria-label={t("clarification.title")} data-testid="clarification-panel">
      <h2 className="text-lg font-semibold">{t("clarification.title")}</h2>
      {view.answering === true && !open && (
        <p className="text-sm text-muted-foreground" data-testid="clarification-answering">
          {t("clarification.answering")}
        </p>
      )}
      {open && <OpenRound taskId={taskId} view={view} />}
      {view.unverified > 0 && <p className="text-xs text-muted-foreground">{t("clarification.unverified", { count: view.unverified })}</p>}
      {(view.ownIgnored ?? 0) > 0 && <p className="text-xs text-muted-foreground" data-testid="clarification-own-ignored">{t("clarification.ownIgnored", { count: view.ownIgnored ?? 0 })}</p>}
      <History view={{ ...view, open }} />
    </section>
  );
}
