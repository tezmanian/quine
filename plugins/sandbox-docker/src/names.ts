import { randomBytes } from "node:crypto";
import type { Id } from "@quine/plugin-sdk";
import { SandboxError } from "./errors.js";

/** UUID v7 (RFC 9562): 48 Bit Unix-Millisekunden, danach Zufall. */
export function uuidv7(now: number = Date.now()): Id {
  const b = randomBytes(16);
  b[0] = (now / 2 ** 40) & 0xff;
  b[1] = (now / 2 ** 32) & 0xff;
  b[2] = (now >>> 24) & 0xff;
  b[3] = (now >>> 16) & 0xff;
  b[4] = (now >>> 8) & 0xff;
  b[5] = now & 0xff;
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x70;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Alle Ressourcen einer Sandbox (Container, Proxy, Netze, Ordner) leiten ihre Namen aus der ID ab.
 * Deshalb kann `destroy` auch nach einem Neustart aufräumen, ohne Speicher. Die ID kommt von außen
 * und wird in Ordner- und Containernamen verwendet: nur UUIDs sind zulässig.
 */
export function assertSandboxId(id: string): void {
  if (typeof id !== "string" || !ID.test(id)) {
    throw new SandboxError("invalid_input", "Sandbox-ID muss eine UUID in Kleinbuchstaben sein");
  }
}

export interface ResourceNames {
  container: string;
  proxy: string;
  /** Netz ohne Zugang nach außen: Sandbox und Proxy */
  internalNet: string;
  /** Netz mit Zugang nach außen: nur der Proxy */
  egressNet: string;
}

export const LABEL_MANAGED = "quine.managed";
export const LABEL_SANDBOX = "quine.sandbox";

export function resourceNames(id: string): ResourceNames {
  assertSandboxId(id);
  const prefix = `quine-sbx-${id}`;
  return { container: prefix, proxy: `${prefix}-proxy`, internalNet: `${prefix}-int`, egressNet: `${prefix}-egress` };
}
