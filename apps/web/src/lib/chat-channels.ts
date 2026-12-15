/** Kanäle je Projekt über die Einstellung `chat.channels` (Entscheidung 0042, Baustein F); Regeln gespiegelt von `apps/server/src/settings.ts`. */
export const MAX_CHAT_CHANNELS = 50;
export const CHAT_CHANNEL_PATTERN = /^[a-z][a-z0-9-]{0,30}:[-A-Za-z0-9_.@]{1,100}$/;

/** Die Kanäle aus dem Wert von `chat.channels` (getrimmt, ohne Leere und Doppelte) */
export const parseChannels = (value: string): string[] => [...new Set(value.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== ""))];

export type ChannelError = "format" | "duplicate" | "max" | "conflict";

export type ChannelChange = { ok: true; value: string } | { ok: false; error: ChannelError; project?: string };

/** Anderes Projekt, das einen Kanal schon führt (Name des Projekts) */
export function conflictProject(channel: string, others: ReadonlyArray<{ name: string; channels: readonly string[] }>): string | undefined {
  return others.find((o) => o.channels.includes(channel))?.name;
}

/** Fügt einen Kanal hinzu: Format, Doppelte, Höchstzahl und Belegung in anderen Projekten werden geprüft. */
export function addChannel(current: string, entry: string, others: ReadonlyArray<{ name: string; channels: readonly string[] }> = []): ChannelChange {
  const channel = entry.trim();
  if (!CHAT_CHANNEL_PATTERN.test(channel)) return { ok: false, error: "format" };
  const list = parseChannels(current);
  if (list.includes(channel)) return { ok: false, error: "duplicate" };
  const other = conflictProject(channel, others);
  if (other !== undefined) return { ok: false, error: "conflict", project: other };
  if (list.length >= MAX_CHAT_CHANNELS) return { ok: false, error: "max" };
  return { ok: true, value: [...list, channel].join("\n") };
}

/** Entfernt einen Kanal; der Rest bleibt unverändert in der Reihenfolge. */
export const removeChannel = (current: string, channel: string): string => parseChannels(current).filter((c) => c !== channel.trim()).join("\n");

/** Dienst und Kennung eines Kanals (`telegram:-100`) */
export function splitChannel(channel: string): { service: string; id: string } {
  const at = channel.indexOf(":");
  return at < 0 ? { service: channel, id: "" } : { service: channel.slice(0, at), id: channel.slice(at + 1) };
}
