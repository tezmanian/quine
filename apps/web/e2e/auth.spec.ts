import { writeFileSync } from "node:fs";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

/**
 * Anmeldung mit auth-Plugin (Entscheidung 0017, Abschnitt 4). Dahinter läuft ein Server mit zwei Test-Anbietern (Weiterleitung
 * und Formular, `e2e/fixtures/auth-test`); wer sich über die Weiterleitung anmeldet, bestimmt `loginAs`. Die Tests laufen
 * der Reihe nach und teilen sich den Server: `ada` meldet sich zuerst an und ist damit der erste Admin (QUINE_BOOTSTRAP_ADMIN).
 * Der Rückruf zeigt auf die Web-UI selbst (`/auth/callback/test`); ein fremder Anbieter wird nie aufgerufen.
 */
test.describe.configure({ mode: "serial" });

const loginAs = (who: string): void => writeFileSync(process.env["QUINE_E2E_LOGIN_FILE"] ?? "", who);

/** Meldet über den Weiterleitungs-Anbieter an; `next` wie in `/login?next=…`. */
async function signIn(page: Page, who: string, next?: string): Promise<void> {
  loginAs(who);
  await page.goto(next === undefined ? "/login" : `/login?next=${encodeURIComponent(next)}`);
  await page.getByTestId("login-test").click();
}

async function newUser(browser: Browser, who: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ locale: "de-DE" });
  const page = await context.newPage();
  await signIn(page, who);
  await expect(page.getByTestId("user-menu")).toBeVisible();
  return { context, page };
}

test("ohne Sitzung: Umleitung auf /login mit Ziel; /api ist 401", async ({ page, request }) => {
  expect((await request.post("/api/ticket")).status()).toBe(401);
  await page.goto("/projects");
  await expect(page).toHaveURL(/\/login\?next=%2Fprojects$/);
  await expect(page.getByTestId("login-test")).toBeVisible();
});

test("Anmeldung per Weiterleitung: zurück zur ursprünglichen Seite, Cookie HttpOnly und Lax, Kopfzeile mit Name und Rolle", async ({ page, context }) => {
  await signIn(page, "ada", "/projects");
  await expect(page).toHaveURL(/\/projects$/);
  await expect(page.getByTestId("user-name")).toHaveText("Ada Admin");
  await expect(page.getByTestId("user-role")).toContainText("Admin");
  await expect(page.getByTestId("create-project")).toBeVisible();

  const cookie = (await context.cookies()).find((c) => c.name === "quine_auth");
  expect(cookie).toBeDefined();
  expect(cookie?.httpOnly).toBe(true);
  expect(cookie?.sameSite).toBe("Lax");
  // Das Token ist für Skripte der Seite nicht sichtbar
  expect(await page.evaluate(() => document.cookie)).not.toContain("quine_auth");
});

test("ein externes Ziel (next) wird ignoriert", async ({ browser, baseURL }) => {
  for (const next of ["//evil.test", "https://evil.test/x", "/\\evil.test"]) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, "ada", next);
    await expect(page.getByTestId("user-menu")).toBeVisible();
    expect(new URL(page.url()).origin).toBe(new URL(baseURL ?? "").origin);
    expect(new URL(page.url()).pathname).toBe("/");
    await context.close();
  }
});

test("Anmeldung über das Formular; falsches Passwort zeigt eine Meldung", async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto("/login?next=%2Fsettings");
  const form = page.getByTestId("login-form-testform");
  await form.getByLabel("Benutzer").fill("dave");
  await form.getByLabel("Passwort").fill("falsch");
  await form.getByRole("button", { name: /anmelden/ }).click();
  await expect(form.getByTestId("form-error")).toContainText("Anmeldung fehlgeschlagen");
  await form.getByLabel("Passwort").fill("pw-dave");
  await form.getByRole("button", { name: /anmelden/ }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByTestId("user-name")).toHaveText("Dave Gast");
  await context.close();
});

test("Betrachter: keine Formulare zum Anlegen, Hinweis statt Formular; keine Benutzerverwaltung", async ({ browser }) => {
  const { context, page } = await newUser(browser, "carol");
  await expect(page.getByTestId("user-role")).toContainText("Betrachter");
  await page.goto("/projects");
  await expect(page.getByTestId("create-project")).toHaveCount(0);
  await expect(page.getByTestId("no-permission")).toBeVisible();
  await page.goto("/chat");
  await expect(page.getByTestId("chat-form")).toHaveCount(0);
  await expect(page.getByTestId("no-permission")).toBeVisible();
  await page.goto("/admin/users");
  await expect(page.getByTestId("forbidden")).toBeVisible();
  await expect(page.getByTestId("user-table")).toHaveCount(0);
  await context.close();
});

test("Admin: Rolle ändern und sperren; die gesperrte Sitzung landet auf /login", async ({ browser, page }) => {
  const bob = await newUser(browser, "bob");
  await signIn(page, "ada");
  await page.goto("/admin/users");
  const row = page.getByTestId("user-row-Bob Mitglied");
  await expect(row).toBeVisible();
  await expect(page.getByTestId("user-row-Ada Admin")).toContainText("Das sind Sie");

  await row.getByLabel("Rolle von Bob Mitglied").selectOption("member");
  await row.getByTestId("save-role").click();
  await expect(row.getByTestId("form-ok")).toContainText("Rolle geändert");
  await page.reload();
  await expect(page.getByTestId("user-row-Bob Mitglied").getByLabel("Rolle von Bob Mitglied")).toHaveValue("member");

  // Mitglied sieht jetzt das Formular zum Senden von Aufgaben, aber keine Projekte-Formulare
  await bob.page.goto("/chat");
  await expect(bob.page.getByTestId("user-role")).toContainText("Mitglied");
  await expect(bob.page.getByTestId("no-permission")).toHaveCount(0);

  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByTestId("user-row-Bob Mitglied").getByTestId("toggle-disabled").click();
  await expect(page.getByTestId("user-row-Bob Mitglied").getByTestId("user-status")).toHaveText("gesperrt");

  await bob.page.goto("/chat");
  await expect(bob.page).toHaveURL(/\/login/);
  await expect(bob.page.getByTestId("login-test")).toBeVisible();
  await bob.context.close();
});

test("der letzte Admin lässt sich nicht herabstufen: Meldung des Servers", async ({ page }) => {
  await signIn(page, "ada");
  await page.goto("/admin/users");
  const row = page.getByTestId("user-row-Ada Admin");
  page.once("dialog", (dialog) => void dialog.accept()); // „Das ist Ihr eigenes Konto“
  await row.getByLabel("Rolle von Ada Admin").selectOption("viewer");
  await row.getByTestId("save-role").click();
  await expect(row.getByTestId("form-error")).toContainText("letzte aktive Admin");
});

test("API-Tokens (Entscheidung 0032): Link im Menü, Token nur einmal sichtbar, Rollenwahl begrenzt, Widerruf", async ({ page, browser }) => {
  await signIn(page, "ada");
  await page.getByTestId("api-tokens-link").click();
  await expect(page).toHaveURL(/\/profile\/api-tokens$/);
  await expect(page.locator("#token-role option")).toHaveCount(4); // admin: viewer, member, maintainer, admin
  await page.locator("#token-name").fill("Claude");
  await page.getByTestId("create-api-token").click();
  await expect(page.getByTestId("api-token-value")).toContainText("qat_");
  await expect(page.getByTestId("api-token-box")).toContainText("nur dieses eine Mal");
  await page.reload();
  await expect(page.getByTestId("api-token-value")).toHaveCount(0);
  const row = page.getByTestId("api-token-row-Claude");
  await expect(row).toBeVisible();
  await expect(row).not.toContainText("qat_");
  page.once("dialog", (dialog) => void dialog.accept());
  await row.getByTestId("revoke-api-token-Claude").click();
  await expect(page.getByTestId("api-token-row-Claude")).toHaveCount(0);

  // Wer nur viewer ist, kann nur viewer wählen
  const carol = await newUser(browser, "carol");
  await carol.page.goto("/profile/api-tokens");
  await expect(carol.page.locator("#token-role option")).toHaveCount(1);
  await carol.context.close();
});

test("Abmelden schließt den WebSocket, öffnet keinen neuen und leitet nach /login", async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.addInitScript(() => {
    const w = window as unknown as { __sockets: WebSocket[]; WebSocket: typeof WebSocket };
    const Native = w.WebSocket;
    w.__sockets = [];
    w.WebSocket = class extends Native {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args);
        w.__sockets.push(this);
      }
    };
  });
  await signIn(page, "ada");
  await expect(page.getByTestId("user-menu")).toBeVisible();
  const states = (): Promise<number[]> => page.evaluate(() => (window as unknown as { __sockets: WebSocket[] }).__sockets.map((s) => s.readyState));
  await expect.poll(async () => (await states()).includes(1)).toBe(true);

  await page.getByTestId("logout").click();
  await expect(page).toHaveURL(/\/login/);
  await expect.poll(async () => (await states()).every((s) => s === 3)).toBe(true);
  const count = (await states()).length;
  await page.waitForTimeout(3000); // länger als die erste Wiederholung (1 s)
  expect((await states()).length).toBe(count);
  expect((await context.cookies()).find((c) => c.name === "quine_auth")).toBeUndefined();

  // Nach dem Abmelden ist die Seite wieder geschlossen
  await page.goto("/projects");
  await expect(page).toHaveURL(/\/login\?next=%2Fprojects/);
  await context.close();
});

test("Sperre durch den Admin: der Server schließt die Live-Verbindung (4401), die UI verbindet nicht in einer Schleife neu", async ({ browser, page }) => {
  const carol = await newUser(browser, "carol");
  await carol.page.addInitScript(() => {
    const w = window as unknown as { __sockets: WebSocket[]; WebSocket: typeof WebSocket };
    const Native = w.WebSocket;
    w.__sockets = [];
    w.WebSocket = class extends Native {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args);
        w.__sockets.push(this);
      }
    };
  });
  await carol.page.goto("/projects");
  const states = (): Promise<number[]> => carol.page.evaluate(() => (window as unknown as { __sockets: WebSocket[] }).__sockets.map((s) => s.readyState));
  await expect.poll(async () => (await states()).includes(1)).toBe(true);

  await signIn(page, "ada");
  await page.goto("/admin/users");
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByTestId("user-row-Carol Betrachterin").getByTestId("toggle-disabled").click();
  await expect(page.getByTestId("user-row-Carol Betrachterin").getByTestId("user-status")).toHaveText("gesperrt");

  // Nach dem Schließen holt die UI höchstens ein neues Ticket: Es kommt 401, die Wiederholung endet.
  await expect.poll(async () => (await states()).every((s) => s === 3)).toBe(true);
  const count = (await states()).length;
  await carol.page.waitForTimeout(4000); // länger als die feste Wartezeit nach 4401 (1 s) und der erste Backoff
  expect((await states()).length).toBe(count);
  await carol.context.close();
});
