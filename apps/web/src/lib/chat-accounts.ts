/** Chat-Konten (Entscheidung 0042, Baustein F); gespiegelt von `apps/server/src/chat-accounts.ts`. Nie Codes oder Tokens in Logs. */
export interface ChatAccountView {
  id: string;
  service: string;
  /** Kennung im Dienst (nur zur Anzeige) */
  subject: string;
  name?: string;
}

/** Antwort von `POST /api/chat/bind-code`: der Code steht nur in dieser einen Antwort */
export interface ChatBindCode {
  service: string;
  code: string;
  expiresAt: string;
}

/** Dienste, für die der Server Einmalcodes ausgibt (gespiegelt von `CHAT_PROVIDERS`) */
export const CHAT_SERVICES: readonly string[] = ["discord", "matrix", "slack", "teams", "telegram"];

/** Gültigkeit eines Einmalcodes in Minuten (Anzeige; der Server setzt den Ablauf) */
export const BIND_CODE_MINUTES = 10;

export const isChatService = (service: string): boolean => CHAT_SERVICES.includes(service);
