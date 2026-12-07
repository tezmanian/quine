import type { Plan, Task } from "@quine/plugin-sdk";
import { z } from "zod";

/** Wo der Agent den Plan ablegt (im Klon, damit Schreibrechte und Pfade sicher stimmen); der Worker liest ihn danach. */
export const PLAN_FILE = "/workspace/.quine/plan.json";

export const planSchema = z.object({
  summary: z.string().trim().min(1, "summary fehlt oder ist leer"),
  steps: z.array(z.string()).default([]),
  files: z.array(z.string()).default([]),
  tests: z.array(z.string()).default([]),
  risks: z.array(z.string()).default([]),
  evidenceIds: z.array(z.string()).default([]),
});
export type PlanResult = z.infer<typeof planSchema>;

const list = (items: readonly string[]): string => (items.length === 0 ? "(keine)" : items.map((s, i) => `${i + 1}. ${s}`).join("\n"));

/** Frühere Pläne dieser Aufgabe, die ein Mensch abgelehnt hat, samt Kommentar: Der neue Plan soll darauf eingehen. */
function rejectedPlans(plans: readonly Plan[]): string {
  const rejected = plans.filter((p) => p.approval?.decision === "rejected");
  if (rejected.length === 0) return "";
  return [
    "",
    "Frühere Pläne wurden abgelehnt. Gehe auf die Kommentare ein und mache es diesmal anders:",
    ...rejected.map((p, i) => `- Plan ${i + 1}: „${p.summary}“ – Ablehnung: ${p.approval?.comment ?? "(ohne Kommentar)"}`),
  ].join("\n");
}

/**
 * Prompt für die Planungsphase. Der Agent soll nichts im Projekt ändern, sondern den Plan als JSON in eine Datei schreiben,
 * die der Worker danach liest (die Zusammenfassung am Ende eines Laufs ist dafür zu kurz).
 */
export function planPrompt(task: Pick<Task, "title" | "body">, plans: readonly Plan[]): string {
  return [
    "Du bist ein Software-Entwickler und arbeitest in einem Git-Repository (Arbeitsordner /workspace).",
    "In dieser Phase PLANST du nur: Ändere keine Dateien des Projekts, führe nichts aus, was etwas verändert.",
    "",
    `Aufgabe: ${task.title}`,
    task.body.trim() === "" ? "" : `\n${task.body.trim()}`,
    rejectedPlans(plans),
    "",
    `Sieh dir das Projekt an und schreibe einen Plan als JSON-Datei nach ${PLAN_FILE} (lege den Ordner an, falls nötig).`,
    "Inhalt genau in dieser Form, alle Texte auf Deutsch:",
    "{",
    '  "summary": "ein bis drei Sätze: was geändert wird und warum",',
    '  "steps": ["Schritt 1", "Schritt 2"],',
    '  "files": ["Pfad/der/Dateien/die/sich/ändern.ts"],',
    '  "tests": ["welche Tests laufen oder neu entstehen"],',
    '  "risks": ["was schiefgehen kann"]',
    "}",
    "Antworte danach mit einem einzigen Satz. Committe nichts und pushe nichts.",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/** Hinweis im build-Prompt, wenn der Worker den Stand eines früheren Laufs übernommen hat (Entscheidung 0019, Baustein C). */
export const RESUMED_NOTE = "Ein früherer Lauf hat bereits gearbeitet; die Änderungen liegen im Arbeitsordner. Prüfe den Stand und mach weiter.";

/** Prompt für die Umsetzung eines freigegebenen Plans. */
export function buildPrompt(task: Pick<Task, "title" | "body">, plans: readonly Plan[], resumed = false): string {
  const approved = [...plans].reverse().find((p) => p.approval?.decision === "approved");
  return [
    "Du bist ein Software-Entwickler und arbeitest in einem Git-Repository (Arbeitsordner /workspace).",
    "Setze die folgende Aufgabe nach dem freigegebenen Plan um.",
    "",
    `Aufgabe: ${task.title}`,
    task.body.trim() === "" ? "" : `\n${task.body.trim()}`,
    "",
    approved === undefined ? "Es gibt keinen freigegebenen Plan; arbeite nach bestem Wissen und halte dich an die Aufgabe." : `Freigegebener Plan: ${approved.summary}`,
    approved === undefined ? "" : `Schritte:\n${list(approved.steps)}`,
    approved === undefined ? "" : `Betroffene Dateien:\n${list(approved.files)}`,
    approved === undefined ? "" : `Tests:\n${list(approved.tests)}`,
    approved === undefined ? "" : `Risiken:\n${list(approved.risks)}`,
    approved?.approval?.comment ? `Hinweis bei der Freigabe: ${approved.approval.comment}` : "",
    "",
    ...(resumed ? [RESUMED_NOTE, ""] : []),
    "Führe vorhandene Tests aus und stelle sicher, dass sie bestehen. Committe nicht und pushe nicht: Das übernimmt der Worker nach dem Lauf.",
    "Antworte am Ende mit einer kurzen Zusammenfassung dessen, was du geändert hast.",
  ]
    .filter((line, i, all) => !(line === "" && all[i - 1] === ""))
    .join("\n");
}

/** Prompt je nach Phase des Laufs. */
export function promptFor(phase: "plan" | "build", task: Pick<Task, "title" | "body">, plans: readonly Plan[], resumed = false): string {
  return phase === "plan" ? planPrompt(task, plans) : buildPrompt(task, plans, resumed);
}
