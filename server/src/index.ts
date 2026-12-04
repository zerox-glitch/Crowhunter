import http from "node:http";
import { config } from "./config.js";
import { createApp } from "./app.js";
import { db, getActivity, getRecentEvents, getSettings, getStats, pruneOldData } from "./db.js";
import { eventService } from "./events.js";
import { logger } from "./logger.js";
import { broadcast, clientCount, closeAllClients, initRealtime } from "./realtime.js";
import { youtube } from "./youtube.js";

function getState() {
  const settings = getSettings();
  return {
    settings,
    stats: getStats(),
    connection: youtube.getStatus(),
    queueDepth: eventService.queueDepth,
    recentEvents: getRecentEvents(100),
    activity: getActivity(100),
    security: { adminRequired: Boolean(config.adminToken) },
    testEventsAllowed: settings.mode === "test" || config.allowTestEvents,
    serverTime: Date.now()
  };
}

const app = createApp(getState);
const server = http.createServer(app);
const wss = initRealtime(server, getState);
eventService.setTransport({ broadcast, clientCount });

server.listen(config.port, config.host, () => {
  logger.info(
    {
      url: config.appBaseUrl,
      overlay: `${config.appBaseUrl}/overlay`,
      dashboard: `${config.appBaseUrl}/dashboard`,
      mode: getSettings().mode
    },
    "CROW HUNTER server started"
  );
  void youtube.initialize();
});

const stateTimer = setInterval(() => {
  broadcast({ type: "state", state: getState() });
}, 5_000);
stateTimer.unref();

const pruneTimer = setInterval(pruneOldData, 6 * 60 * 60_000);
pruneTimer.unref();

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "Shutting down CROW HUNTER");
  clearInterval(stateTimer);
  clearInterval(pruneTimer);
  closeAllClients();
  wss.close();
  server.close(() => {
    try {
      db.close();
    } catch {
      // Database may already be closed.
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 8_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason instanceof Error ? reason.message : String(reason) }, "Unhandled rejection");
});
process.on("uncaughtException", (error) => {
  logger.fatal({ err: error.message, stack: error.stack }, "Uncaught exception");
  shutdown("uncaughtException");
});
