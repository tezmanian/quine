import { expect, test } from "./fixtures/isolated";
import { UI_TOKEN } from "../playwright.config";

/**
 * Läuft alphabetisch vor `smoke.spec.ts` und hinterlässt absichtlich Altlasten: ein eigenes Projekt mit abgebrochener und
 * abhängiger Aufgabe sowie geänderte Projekt-Einstellungen. Der Smoke-Test muss trotzdem grün sein (Reihenfolge egal).
 */
test("Vorlauf: Projekt mit abgebrochener und abhängiger Aufgabe", async ({ request }) => {
  const api = (method: "POST" | "PATCH", path: string, data: unknown) =>
    request.fetch(`http://127.0.0.1:3101/api${path}`, { method, data, headers: { authorization: `Bearer ${UI_TOKEN}` } });
  const name = `Vorlauf-${Date.now().toString(36)}`;
  const project = await api("POST", "/projects", { name, repoUrl: "https://example.test/acme/vorlauf", scmPlugin: "@quine/plugin-scm-fake", automation: "semi-auto" });
  expect(project.status()).toBe(201);
  const { id } = (await project.json()) as { id: string };
  const first = await api("POST", "/tasks", { projectId: id, title: "Vorlauf abgebrochen", body: "x" });
  expect(first.status()).toBe(201);
  const firstId = ((await first.json()) as { id: string }).id;
  expect((await api("POST", `/tasks/${firstId}/cancel`, {})).status()).toBe(200);
  const second = await api("POST", "/tasks", { projectId: id, title: "Vorlauf abhängig", body: "x", dependsOn: [firstId] });
  expect(second.status()).toBe(201);
  expect((await api("PATCH", `/projects/${id}/settings`, { "board.archiveAfterDays": 0 })).status()).toBe(200);
});
