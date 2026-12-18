import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { WebSocketServer } from "ws";
import { createApp } from "./app.js";
import { createChatInboundApp } from "./chat-inbound.js";
import { createMcpApp } from "./mcp-app.js";
import type { Quine } from "./quine.js";

export interface RunningServer {
  /** Tatsächlicher Port (wichtig bei `port: 0`) */
  port: number;
  /** Tatsächlicher Port des MCP-Listeners; fehlt ohne `QUINE_MCP_PORT` */
  mcpPort?: number;
  /** Tatsächlicher Port des Teams-Eingangs; fehlt ohne `QUINE_CHAT_INBOUND_PORT` */
  chatInboundPort?: number;
  close(): Promise<void>;
}

/**
 * Öffnet den HTTP-Port mit WebSocket-Unterstützung für `/events`. Mit `QUINE_MCP_PORT` (oder `options.mcpPort`) kommt ein zweiter
 * Port dazu, der ausschließlich `/mcp` bedient (Entscheidung 0032): auf dem Hauptport gibt es `/mcp` nicht.
 */
export async function listen(quine: Quine, options: { port?: number; host?: string; mcpPort?: number; mcpHost?: string; chatInboundPort?: number; chatInboundHost?: string } = {}): Promise<RunningServer> {
  const app = createApp(quine);
  const wss = new WebSocketServer({ noServer: true });
  const host = options.host ?? quine.config.host;
  const port = options.port ?? quine.config.port;
  const main = await new Promise<{ port: number; close: () => Promise<void> }>((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port, hostname: host, websocket: { server: wss } }, (info: AddressInfo) => {
      quine.log.info("Server läuft", { host, port: info.port });
      resolve({
        port: info.port,
        close: () =>
          new Promise<void>((done) => {
            for (const client of wss.clients) client.terminate();
            wss.close();
            server.close(() => done());
            // Offene Keep-Alive-Verbindungen nicht abwarten.
            (server as { closeAllConnections?: () => void }).closeAllConnections?.();
          }),
      });
    });
    server.once("error", reject);
  });

  const mcpPort = options.mcpPort ?? quine.config.mcpPort;
  const chatPort = options.chatInboundPort ?? quine.config.chatInboundPort;
  if (mcpPort === undefined && chatPort === undefined) return main;
  const extra: { close: () => Promise<void> }[] = [main];
  const result: RunningServer = { port: main.port, close: async () => void (await Promise.all(extra.map((s) => s.close()))) };
  try {
    if (mcpPort !== undefined) {
      const mcpHost = options.mcpHost ?? quine.config.mcpHost;
      const mcp = await listenOn(createMcpApp(quine), mcpPort, mcpHost, (port) => quine.log.info("MCP-Port läuft (nur /mcp)", { host: mcpHost, port }));
      extra.push(mcp);
      result.mcpPort = mcp.port;
    }
    if (chatPort !== undefined) {
      const chatHost = options.chatInboundHost ?? quine.config.chatInboundHost;
      const chat = await listenOn(createChatInboundApp(quine), chatPort, chatHost, (port) => quine.log.info("Teams-Eingang läuft (nur POST /api/chat/teams/messages)", { host: chatHost, port }));
      extra.push(chat);
      result.chatInboundPort = chat.port;
    }
    return result;
  } catch (error) {
    await Promise.all(extra.map((s) => s.close()));
    throw error;
  }
}

/** Startet einen zusätzlichen Listener mit einer eigenen App (ohne WebSocket) */
function listenOn(app: { fetch: (request: Request) => Response | Promise<Response> }, port: number, hostname: string, onListening: (port: number) => void): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port, hostname }, (info: AddressInfo) => {
      onListening(info.port);
      resolve({
        port: info.port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            (server as { closeAllConnections?: () => void }).closeAllConnections?.();
          }),
      });
    });
    server.once("error", reject);
  });
}
