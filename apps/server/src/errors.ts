import { ZodError } from "zod";
import { ConfigError, FactoryError, InvalidTransitionError } from "@quine/core";

/** Fehler mit festem HTTP-Status; `code` ist stabil für die UI. */
export class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 503,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Die Sperre auf den Job gehört dem Aufrufer nicht (mehr); gleiche Antwort wie bei `LockLostError` des Speichers. */
export const lockLost = (jobId: string): ApiError =>
  new ApiError(409, "lock_lost", `Sperre für Job ${jobId} verloren: Token passt nicht zur aktuellen Vergabe`, { jobId });

export const notFound = (what: string, id: string): ApiError => new ApiError(404, "not_found", `${what} ${id} nicht gefunden`);

/**
 * Fehler des Storage-Plugins werden über den Klassennamen erkannt, nicht über `instanceof`:
 * Der Plugin-Host lädt das Plugin über seinen Pfad, der Server würde es sonst ein zweites Mal importieren
 * und hätte eine andere Klasse.
 */
export function isNamed(error: unknown, name: string): error is Error {
  return error instanceof Error && error.name === name;
}

export interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

/** Übersetzt Fehler in HTTP-Antworten; Unbekanntes wird als 500 ohne Details beantwortet. */
export function toHttpError(error: unknown): { status: number; body: ErrorBody } | undefined {
  if (error instanceof ApiError) {
    return { status: error.status, body: errorBody(error.code, error.message, error.details) };
  }
  if (error instanceof InvalidTransitionError) {
    return { status: 409, body: errorBody(error.code, error.message, { from: error.from, event: error.event }) };
  }
  if (isNamed(error, "LockLostError")) {
    const jobId = (error as Error & { jobId?: string }).jobId;
    return { status: 409, body: errorBody("lock_lost", error.message, jobId === undefined ? undefined : { jobId }) };
  }
  if (isNamed(error, "NotFoundError")) {
    return { status: 404, body: errorBody("not_found", error.message) };
  }
  if (error instanceof ConfigError) {
    return { status: 400, body: errorBody(error.code, error.message, error.issues) };
  }
  if (error instanceof ZodError) {
    return {
      status: 400,
      body: errorBody(
        "invalid_request",
        "Ungültige Anfrage",
        error.issues.map((i) => `${i.path.join(".") || "(Wurzel)"}: ${i.message}`),
      ),
    };
  }
  if (error instanceof FactoryError) {
    return { status: 400, body: errorBody(error.code, error.message) };
  }
  return undefined;
}

function errorBody(code: string, message: string, details?: unknown): ErrorBody {
  return { error: details === undefined ? { code, message } : { code, message, details } };
}
