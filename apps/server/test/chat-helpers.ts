import type { Project } from "@quine/plugin-sdk";
import type { ChatInbound } from "../src/chat-extensions.js";
import { authFakeState, chatState, loginAs, setup, type Harness, type SetupOptions } from "./helpers.js";

export interface Person {
  id: string;
  session: string;
  /** Kennung des Chat-Kontos (Telegram-Nutzer) */
  chat: string;
}

export interface ChatEnv {
  h: Harness;
  ada: Person; // admin
  bob: Person; // member
  carol: Person; // viewer
  dave: Person; // maintainer
  project: Project;
  /** Schickt ein Ereignis wie der Dienst; liefert die Kennung der Nachricht */
  say(from: { chat: string; name?: string; bot?: boolean }, text: string, over?: Partial<ChatInbound>): Promise<ChatInbound>;
  /** Bindet das Chat-Konto der Person (Einmalcode, Direktnachricht) */
  bind(person: Person): Promise<void>;
  /** Schaltet `chat.*` im Projekt ein und meldet den Dienst an */
  enable(settings?: Record<string, unknown>): Promise<void>;
}

export const CHANNEL = "-1001";
export const MATRIX_ROOM = "!abc:example.org";

/** Server mit auth-Plugin, vier Benutzern (admin, member, viewer, maintainer), Fake-Chat-Plugin und einem Projekt. */
export async function chatSetup(options: SetupOptions & { project?: Record<string, unknown>; service?: "matrix" | "telegram" } = {}): Promise<ChatEnv> {
  const { project: projectOver, service = "telegram", ...rest } = options;
  const channelId = service === "matrix" ? MATRIX_ROOM : CHANNEL;
  const h = await setup({ auth: { allowedUsers: ["ada", "bob", "carol", "dave"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" }, extraPlugins: [service === "matrix" ? "chat-fake-matrix" : "chat-fake"], ...rest });
  Object.assign(authFakeState().accounts, {
    ada: { subject: "1", login: "ada" },
    bob: { subject: "2", login: "bob" },
    carol: { subject: "3", login: "carol" },
    dave: { subject: "4", login: "dave" },
  });
  const person = async (key: string, chat: string): Promise<Person> => {
    const r = (await loginAs(h, key)).json;
    return { id: r.user.id, session: r.sessionToken, chat };
  };
  const ada = await person("ada", "9001");
  const bob = await person("bob", "9002");
  const carol = await person("carol", "9003");
  const dave = await person("dave", "9004");
  await h.quine.storage.auth?.users.update(bob.id, { role: "member" });
  await h.quine.storage.auth?.users.update(dave.id, { role: "maintainer" as never });
  const project = await h.project(projectOver);
  let n = 0;
  const env: ChatEnv = {
    h,
    ada,
    bob,
    carol,
    dave,
    project,
    async say(from, text, over = {}) {
      n++;
      const event: ChatInbound = { service, id: `u${n}`, channel: channelId, direct: false, sender: { id: from.chat, name: from.name ?? "Jemand", bot: from.bot ?? false }, text, ref: `${channelId}:${100 + n}`, ...over };
      const handler = chatState().handler;
      if (!handler) throw new Error("Der Chat-Dienst ist nicht angemeldet");
      await handler(event);
      return event;
    },
    async bind(person) {
      const { code } = await h.quine.chatAccounts.issueCode(person.id, service);
      await env.say({ chat: person.chat }, code, { direct: true, channel: person.chat });
    },
    async enable(settings = {}) {
      const r = await h.api("PATCH", `/api/projects/${project.id}/settings`, { "chat.enabled": true, "chat.channels": `${service}:${channelId}`, ...settings });
      if (r.status !== 200) throw new Error(`Einstellungen: ${r.status} ${JSON.stringify(r.json)}`);
      await h.quine.chat.sync();
    },
  };
  return env;
}
