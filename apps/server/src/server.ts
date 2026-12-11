import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { WebSocketServer } from "ws";
import { createApp } from "./app.js";
import { createMcpApp } from "./mcp-app.js";
import type { Quine } from "./quine.js";

export interface RunningServer {
  /** Tatsächlicher Port (wichtig bei `port: 0`) */
  port: number;
  /** Tatsächlicher Port des MCP-Listeners; fehlt ohne `QUINE_MCP_PORT` */
  mcpPort?: number;
  close(): Promise<void>;
}

/**
 * Öffnet den HTTP-Port mit WebSocket-Unterstützung für `/events`. Mit `QUINE_MCP_PORT` (oder `options.mcpPort`) kommt ein zweiter
 * Port dazu, der ausschließlich `/mcp` bedient (Entscheidung 0032): auf dem Hauptport gibt es `/mcp` nicht.
 */
export async function listen(quine: Quine, options: { port?: number; host?: string; mcpPort?: number; mcpHost?: string } = {}): Promise<RunningServer> {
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
  if (mcpPort === undefined) return main;
  const mcpHost = options.mcpHost ?? quine.config.mcpHost;
  const mcpApp = createMcpApp(quine);
  try {
    const mcp = await new Promise<{ port: number; close: () => Promise<void> }>((resolve, reject) => {
      const server = serve({ fetch: mcpApp.fetch, port: mcpPort, hostname: mcpHost }, (info: AddressInfo) => {
        quine.log.info("MCP-Port läuft (nur /mcp)", { host: mcpHost, port: info.port });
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
    return { port: main.port, mcpPort: mcp.port, close: async () => void (await Promise.all([main.close(), mcp.close()])) };
  } catch (error) {
    await main.close();
    throw error;
  }
}
