import { test as base } from "@playwright/test";
import { CONTROL_PORT } from "../../playwright.config";

/**
 * Wie `test`, setzt aber vor jedem Test den geteilten Zustand der Fakes im e2e-Stack zurück (Steuer-Port, siehe
 * `resetFakeState` in global-setup.ts). Die Reihenfolge der Spec-Dateien spielt dann keine Rolle.
 */
export const test = base.extend<{ isolated: void }>({
  isolated: [
    async ({}, use) => {
      const res = await fetch(`http://127.0.0.1:${CONTROL_PORT}/reset`, { method: "POST" });
      if (res.status !== 204) throw new Error(`Zurücksetzen des Fake-Zustands: ${res.status}`);
      await use();
    },
    { auto: true },
  ],
});

export { expect } from "@playwright/test";
