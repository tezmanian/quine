import { SandboxError } from "@quine/plugin-sandbox-docker";

/** Fehlercodes, die auf die Umgebung zeigen (Docker, Image, Container-Start) und nicht auf einen Fehler im Test. */
export const DOCKER_ENVIRONMENT_CODES: readonly string[] = ["create_failed", "docker_unavailable", "image_failed"];

/** `true`, wenn der Fehler bedeutet: Docker ist nicht bereit (z. B. Docker Hub liefert das Image nicht). */
export function isDockerEnvironmentError(error: unknown): error is SandboxError {
  return error instanceof SandboxError && DOCKER_ENVIRONMENT_CODES.includes(error.code);
}
