import { startStack } from "./global-setup";
import { AUTH_SERVER_PORT, AUTH_WEB_PORT } from "../playwright.auth.config";

/** Eigener Stack für `auth.spec.ts`: Server mit Test-Anbietern, damit `smoke.spec.ts` ohne auth-Plugin unverändert läuft. */
export default async function globalSetup(): Promise<() => Promise<void>> {
  return startStack({ serverPort: AUTH_SERVER_PORT, webPort: AUTH_WEB_PORT, auth: true });
}
