import type { Server as HttpServer, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import { nanoid } from "nanoid";
import { eventService } from "./events.js";
import { getActivity, getRecentEvents, getStats, recordElimination } from "./db.js";
import { logger } from "./logger.js";

interface Client {
  id: string;
  socket: WebSocket;
  role: "overlay" | "dashboard" | "unknown";
  alive: boolean;
  messageBudget: number;
}

const clients = new Map<string, Client>();
let snapshotProvider: () => unknown = () => ({});

const messageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), role: z.enum(["overlay", "dashboard"]) }),
  z.object({ type: z.literal("event:complete"), eventId: z.string().min(1).max(300) }),
  z.object({
    type: z.literal("crow:eliminated"),
    eventId: z.string().min(1).max(300),
    eliminationId: z.string().min(1).max(400)
  }),
  z.object({ type: z.literal("ping") })
]);

export function initRealtime(
  server: HttpServer,
  getSnapshot: () => unknown
): WebSocketServer {
  snapshotProvider = getSnapshot;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 16 * 1024,
    clientTracking: false
  });

  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    if (pathname !== "/ws") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
  });

  wss.on("connection", (socket) => {
    const client: Client = {
      id: nanoid(),
      socket,
      role: "unknown",
      alive: true,
      messageBudget: 100
    };
    clients.set(client.id, client);
    send(socket, { type: "state", state: snapshotProvider() });
    send(socket, {
      type: "activity",
      activity: getActivity(100),
      recentEvents: getRecentEvents(100)
    });
    send(socket, { type: "stats", stats: getStats() });
    eventService.handleClientCount(clients.size);

    socket.on("pong", () => {
      client.alive = true;
    });

    socket.on("message", (raw) => {
      client.messageBudget -= 1;
      if (client.messageBudget < 0) return;
      let decoded: unknown;
      try {
        decoded = JSON.parse(raw.toString());
      } catch {
        return;
      }
      const parsed = messageSchema.safeParse(decoded);
      if (!parsed.success) return;
      const message = parsed.data;
      if (message.type === "hello") {
        client.role = message.role;
      } else if (message.type === "event:complete") {
        eventService.complete(message.eventId);
      } else if (message.type === "crow:eliminated") {
        if (recordElimination(message.eliminationId, message.eventId)) {
          broadcast({ type: "stats", stats: getStats() });
        }
      } else if (message.type === "ping") {
        send(socket, { type: "pong", at: Date.now() });
      }
    });

    socket.on("close", () => {
      clients.delete(client.id);
      eventService.handleClientCount(clients.size);
    });

    socket.on("error", (error) => {
      logger.warn({ err: error.message, clientId: client.id }, "WebSocket client error");
    });
  });

  const heartbeat = setInterval(() => {
    for (const client of clients.values()) {
      client.messageBudget = 100;
      if (!client.alive) {
        client.socket.terminate();
        clients.delete(client.id);
        continue;
      }
      client.alive = false;
      client.socket.ping();
    }
    eventService.handleClientCount(clients.size);
  }, 30_000);
  heartbeat.unref();

  wss.on("close", () => clearInterval(heartbeat));
  return wss;
}

function send(socket: WebSocket, message: unknown): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

export function broadcast(message: unknown): void {
  const payload = JSON.stringify(message);
  for (const client of clients.values()) {
    if (client.socket.readyState === WebSocket.OPEN) client.socket.send(payload);
  }
}

export function clientCount(): number {
  return clients.size;
}

export function closeAllClients(): void {
  for (const client of clients.values()) client.socket.terminate();
  clients.clear();
}
