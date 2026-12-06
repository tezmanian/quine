import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { WebSocketServer } from "ws";
import { createApp } from "./app.js";
import type { Quine } from "./quine.js";

export interface RunningServer {
  /** Tatsächlicher Port (wichtig bei `port: 0`) */
  port: number;
  close(): Promise<void>;
}

/** Öffnet den HTTP-Port mit WebSocket-Unterstützung für `/events`. */
export function listen(quine: Quine, options: { port?: number; host?: string } = {}): Promise<RunningServer> {
  const app = createApp(quine);
  const wss = new WebSocketServer({ noServer: true });
  const host = options.host ?? quine.config.host;
  const port = options.port ?? quine.config.port;
  return new Promise((resolve, reject) => {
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
}
