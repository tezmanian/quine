/**
 * Übersetzung von Bot-Framework-Aktivitäten (Teams) in Ereignisse für den Server. Der Text ist Fremdtext: Er wird nur von HTML befreit und
 * durchgereicht. Wer nicht eindeutig zu einem Mandanten und einem Azure-AD-Benutzer gehört, erzeugt kein Ereignis (fail closed).
 */

export interface TeamsActivity {
  type?: string;
  channelId?: string;
  id?: string;
  name?: string;
  text?: string;
  timestamp?: string;
  serviceUrl?: string;
  replyToId?: string;
  from?: { id?: string; name?: string; aadObjectId?: string; role?: string };
  recipient?: { id?: string; name?: string };
  conversation?: { id?: string; conversationType?: string; tenantId?: string };
  channelData?: { tenant?: { id?: string } };
  entities?: { type?: string; text?: string; mentioned?: { id?: string } }[];
  value?: unknown;
}

export interface InboundEvent {
  service: string;
  id: string;
  channel: string;
  direct: boolean;
  sender: { id: string; name: string; bot: boolean };
  text: string;
  ref: string;
  replyTo?: string;
  button?: "approve" | "reject";
  at?: string;
}

export const SERVICE = "teams";
export const TEAMS_CHANNEL = "msteams";
export const BUTTON_KEY = "quineButton";
export const BUTTON_IDS = ["approve", "reject"] as const;
export const MAX_CONVERSATION_ID = 200;
export const MAX_ACTIVITY_ID = 100;
const CONVERSATION = /^[A-Za-z0-9:_@.;=-]+$/;
const ACTIVITY = /^[A-Za-z0-9:_.=-]+$/;
const AAD_ID = /^[0-9a-fA-F-]{36}$/;

export const isConversationId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_CONVERSATION_ID && CONVERSATION.test(v);
export const isActivityId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_ACTIVITY_ID && ACTIVITY.test(v);

export const makeRef = (conversation: string, activity: string): string => `${conversation}|${activity}`;

/** `<konversation>|<aktivität>` → Teile; `undefined` bei falscher Form, Länge oder Zeichen */
export function parseRef(ref: string): { conversation: string; activity: string } | undefined {
  const parts = ref.split("|");
  if (parts.length !== 2) return undefined;
  const [conversation, activity] = parts;
  return isConversationId(conversation) && isActivityId(activity) ? { conversation, activity } : undefined;
}

/**
 * Kennung des Kanals für `chat.channels` (`<dienst>:<kennung>`, Zeichen `[-A-Za-z0-9_.@]`): Konversations-ID ohne Thread-Anhang
 * (`;messageid=…`), `:` durch `_` ersetzt.
 */
export function channelOf(conversation: string): string {
  return (conversation.split(";")[0] ?? "").replace(/:/g, "_");
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " " };

/** Entfernt HTML-Tags und löst die üblichen Zeichen auf; das Ergebnis ist Text, kein Markup. */
export function stripHtml(text: string): string {
  const noTags = text.replace(/<[^>]*>/g, "");
  return noTags.replace(/&(?:amp|lt|gt|quot|nbsp|#39);/g, (m) => ENTITIES[m] ?? m).replace(/\u00a0/g, " ").trim();
}

export interface TranslateOptions {
  /** Erlaubter Mandant; leer: alles wird verworfen */
  tenantId: string;
}

export interface Translated {
  event: InboundEvent;
  conversation: string;
  serviceUrl: string | undefined;
}

function buttonOf(value: unknown): "approve" | "reject" | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const direct = v[BUTTON_KEY];
  const nested = typeof v["action"] === "object" && v["action"] !== null ? ((v["action"] as Record<string, unknown>)["data"] as Record<string, unknown> | undefined)?.[BUTTON_KEY] : undefined;
  const id = direct ?? nested;
  return (BUTTON_IDS as readonly unknown[]).includes(id) ? (id as "approve" | "reject") : undefined;
}

/** Aktivität → Ereignis; `undefined` für alles, was der Server nie sehen soll. */
export function translateActivity(activity: TeamsActivity, options: TranslateOptions): Translated | undefined {
  if (options.tenantId === "") return undefined;
  if (activity.channelId !== TEAMS_CHANNEL) return undefined;
  const tenant = activity.conversation?.tenantId ?? activity.channelData?.tenant?.id;
  if (typeof tenant !== "string" || tenant.toLowerCase() !== options.tenantId.toLowerCase()) return undefined;
  const from = activity.from;
  const conversation = activity.conversation?.id;
  if (from === undefined || !isConversationId(conversation) || !isActivityId(activity.id)) return undefined;
  if (from.role === "bot" || from.id === activity.recipient?.id) return undefined;
  if (typeof from.aadObjectId !== "string" || !AAD_ID.test(from.aadObjectId)) return undefined;
  const sender = { id: from.aadObjectId.toLowerCase(), name: (from.name ?? from.aadObjectId).slice(0, 100), bot: false };
  const channel = channelOf(conversation);
  const direct = activity.conversation?.conversationType === "personal";
  const at = typeof activity.timestamp === "string" && !Number.isNaN(Date.parse(activity.timestamp)) ? new Date(activity.timestamp).toISOString() : undefined;
  const serviceUrl = typeof activity.serviceUrl === "string" ? activity.serviceUrl : undefined;
  const base = { service: SERVICE, id: activity.id, channel, direct, sender, ...(at === undefined ? {} : { at }) };

  const button = activity.type === "message" || activity.type === "invoke" ? buttonOf(activity.value) : undefined;
  if (button !== undefined) {
    const target = isActivityId(activity.replyToId) ? activity.replyToId : activity.id;
    return { event: { ...base, text: "", ref: makeRef(conversation, target), button }, conversation, serviceUrl };
  }
  if (activity.type !== "message" || typeof activity.text !== "string") return undefined;

  let text = activity.text;
  let mentioned = false;
  for (const e of activity.entities ?? []) {
    if (e.type === "mention" && e.mentioned?.id !== undefined && e.mentioned.id === activity.recipient?.id && typeof e.text === "string" && e.text !== "") {
      text = text.split(e.text).join("");
      mentioned = true;
    }
  }
  text = stripHtml(text);
  if (mentioned && text !== "") text = `@quine ${text}`;
  if (text === "") return undefined;
  const replyTo = isActivityId(activity.replyToId) ? makeRef(conversation, activity.replyToId) : undefined;
  const event: InboundEvent = { ...base, text, ref: makeRef(conversation, activity.id), ...(replyTo === undefined ? {} : { replyTo }) };
  return { event, conversation, serviceUrl };
}
