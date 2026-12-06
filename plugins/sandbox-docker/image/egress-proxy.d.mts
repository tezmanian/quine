import type { Server } from "node:http";

export interface AllowRule {
  wildcard: boolean;
  host: string;
}

export function normalizeHost(host: unknown): string | undefined;
export function parseAllowList(entries: readonly string[]): AllowRule[];
export function isHostAllowed(rules: readonly AllowRule[], host: string): boolean;
export function isPublicAddress(address: string): boolean;

export interface ProxyOptions {
  allow: readonly string[];
  ports?: readonly number[];
  allowPrivate?: boolean;
  lookup?: (host: string) => Promise<{ address: string }>;
  log?: (line: string) => void;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxConnections?: number;
}

export function createProxy(options: ProxyOptions): Server;
