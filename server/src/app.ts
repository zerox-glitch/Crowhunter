import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import multer from "multer";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pinoHttp } from "pino-http";
import { config, oauthConfigured } from "./config.js";
import {
  addActivity,
  getActivity,
  getRecentEvents,
  getSettings,
  getStats,
  resetStats,
  setLikeCount,
  setSubscriberCount,
  updateSettings
} from "./db.js";
import { eventService } from "./events.js";
import { logger } from "./logger.js";
import { broadcast } from "./realtime.js";
import { youtube } from "./youtube.js";
import type { AppSettings } from "./types.js";

const settingsSchema = z.object({
  masterVolume: z.number().min(0).max(1),
  effectsVolume: z.number().min(0).max(1),
  rifleVolume: z.number().min(0).max(1),
  notificationVolume: z.number().min(0).max(1),
  ambienceVolume: z.number().min(0).max(1),
  animationSpeed: z.number().min(0.5).max(2),
  maxActiveCrows: z.number().int().min(1).max(20),
  subscriberEffects: z.boolean(),
  likeEffects: z.boolean(),
  membershipEffects: z.boolean(),
  transparentBackground: z.boolean(),
  showHud: z.boolean(),
  mode: z.enum(["test", "production"])
});

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      fs.mkdirSync(config.uploadDir, { recursive: true });
      cb(null, config.uploadDir);
    },
    filename: (_req, file, cb) => {
      const extension = path.extname(file.originalname).toLowerCase().replace(/[^.a-z0-9]/g, "");
      cb(null, `channel-logo-${Date.now()}-${crypto.randomBytes(5).toString("hex")}${extension}`);
    }
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const allowed = ["image/png", "image/jpeg", "image/webp", "image/gif"];
    cb(null, allowed.includes(file.mimetype));
  }
});

export function createApp(getState: () => unknown): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", "data:", "blob:", "https:"],
          mediaSrc: ["'self'", "data:", "blob:"],
          connectSrc: ["'self'", "ws:", "wss:"],
          fontSrc: ["'self'", "data:"],
          objectSrc: ["'none'"],
          frameAncestors: ["'self'"],
          upgradeInsecureRequests: null
        }
      },
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: "cross-origin" },
      strictTransportSecurity: config.nodeEnv === "production" ? undefined : false
    })
  );
  app.use(express.json({ limit: "64kb" }));
  app.use(
    pinoHttp({
      logger,
      autoLogging: { ignore: (req) => req.url === "/api/health" }
    })
  );

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && config.corsOrigins.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Idempotency-Key");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
    }
    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    next();
  });

  // Reject cross-site browser mutations even when no ADMIN_TOKEN is configured.
  // Non-browser API clients normally omit Origin and are still subject to ADMIN_TOKEN.
  app.use((req, res, next) => {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
      const origin = req.headers.origin;
      if (origin) {
        const sameHost = `${req.protocol}://${req.get("host")}`;
        const allowed = new Set([
          ...config.corsOrigins,
          config.appBaseUrl,
          config.frontendBaseUrl,
          sameHost
        ]);
        if (!allowed.has(origin)) {
          res.status(403).json({ error: "Cross-origin mutation rejected" });
          return;
        }
      }
    }
    next();
  });

  const state = () => getState() as Record<string, unknown>;
  const pushState = () => broadcast({ type: "state", state: state() });
  const publicState = (_req: Request, res: Response) => res.json(state());

  function requireAdmin(req: Request, res: Response, next: NextFunction): void {
    if (!config.adminToken) {
      next();
      return;
    }
    const supplied = req.headers.authorization?.replace(/^Bearer\s+/i, "") ?? "";
    const expected = Buffer.from(config.adminToken);
    const actual = Buffer.from(supplied);
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
      res.status(401).json({ error: "Dashboard authorization required", adminRequired: true });
      return;
    }
    next();
  }

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, uptime: process.uptime(), timestamp: Date.now() });
  });

  // Read-only state is public so a local OBS Browser Source can render without credentials.
  app.get("/api/state", publicState);
  app.get("/api/settings", (_req, res) => res.json(getSettings()));
  app.get("/api/events", (req, res) => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 100)));
    res.json(getRecentEvents(limit));
  });
  app.get("/api/activity", (req, res) => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 100)));
    res.json(getActivity(limit));
  });
app.get("/api/auth/status", (_req, res) => res.json(youtube.getStatus()));
  app.get("/api/admin/verify", requireAdmin, (_req, res) => res.json({ ok: true }));

  app.get("/api/auth/url", requireAdmin, (_req, res, next) => {
    try {
      res.json({ url: youtube.createAuthUrl() });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/auth/callback", async (req, res) => {
    const code = String(req.query.code ?? "");
    const state = String(req.query.state ?? "");
    if (!code || !state) {
      res.redirect(`${config.frontendBaseUrl}/dashboard?auth=error&message=Missing%20OAuth%20response`);
      return;
    }
    try {
      await youtube.handleCallback(code, state);
      pushState();
      res.redirect(`${config.frontendBaseUrl}/dashboard?auth=success`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "OAuth failed";
      logger.error({ err: message }, "OAuth callback failed");
      res.redirect(
        `${config.frontendBaseUrl}/dashboard?auth=error&message=${encodeURIComponent(message.slice(0, 300))}`
      );
    }
  });

  app.post("/api/auth/disconnect", requireAdmin, async (_req, res, next) => {
    try {
      await youtube.disconnect();
      pushState();
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/streams", requireAdmin, async (_req, res, next) => {
    try {
      res.json(await youtube.listStreams());
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/streams/select", requireAdmin, async (req, res, next) => {
    try {
      const parsed = z.object({ broadcastId: z.string().min(1).max(200) }).parse(req.body);
      const stream = await youtube.selectStream(parsed.broadcastId);
      pushState();
      res.json(stream);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/streams/reconnect", requireAdmin, async (_req, res, next) => {
    try {
      await youtube.reconnect();
      pushState();
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/streams/verify", requireAdmin, async (_req, res, next) => {
    try {
      const status = await youtube.verify();
      pushState();
      res.json(status);
    } catch (error) {
      next(error);
    }
  });

  app.put("/api/settings", requireAdmin, (req, res, next) => {
    try {
      const patch = settingsSchema.partial().parse(req.body);
      const settings = updateSettings(patch as Partial<AppSettings>);
      addActivity("info", "Settings updated");
      pushState();
      res.json(settings);
    } catch (error) {
      next(error);
    }
  });

  app.post(
    "/api/logo",
    requireAdmin,
    rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: true, legacyHeaders: false }),
    upload.single("logo"),
    (req, res) => {
      if (!req.file) {
        res.status(400).json({ error: "Upload a PNG, JPEG, WebP, or GIF image up to 5 MB" });
        return;
      }
      const previous = getSettings();
      if (previous.logoPath) {
        const oldPath = path.join(config.uploadDir, path.basename(previous.logoPath));
        fs.rm(oldPath, { force: true }, () => undefined);
      }
      const settings = updateSettings({
        logoPath: req.file.filename,
        logoOriginalName: req.file.originalname.slice(0, 255)
      });
      addActivity("info", `Channel logo uploaded: ${req.file.originalname}`);
      pushState();
      res.json(settings);
    }
  );

  app.delete("/api/logo", requireAdmin, (_req, res) => {
    const previous = getSettings();
    if (previous.logoPath) {
      fs.rmSync(path.join(config.uploadDir, path.basename(previous.logoPath)), { force: true });
    }
    const settings = updateSettings({ logoPath: null, logoOriginalName: null });
    addActivity("info", "Channel logo removed");
    pushState();
    res.json(settings);
  });

  app.post(
    "/api/test/subscriber",
    requireAdmin,
    rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false }),
    (req, res) => {
      if (!testEventsAllowed(res)) return;
      const parsed = z
        .object({ name: z.string().trim().max(60).optional() })
        .parse(req.body ?? {});
      const key = safeIdempotencyKey(req.headers["idempotency-key"]);
      const displayName = `[TEST] ${parsed.name || "Test Subscriber"}`;
      const event = {
        id: `test:subscriber:${key}`,
        type: "subscriber" as const,
        actorName: displayName,
        actorImage: null,
        count: 1,
        source: "test" as const,
        simulated: true,
        message: "Simulated subscriber event — not a real YouTube subscription",
        createdAt: Date.now()
      };
      const queued = eventService.enqueue(event);
      pushState();
      res.status(queued ? 202 : 200).json({ ok: true, queued, event });
    }
  );

  app.post(
    "/api/test/like",
    requireAdmin,
    rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false }),
    (req, res) => {
      if (!testEventsAllowed(res)) return;
      const parsed = z
        .object({ count: z.number().int().min(1).max(100).optional() })
        .parse(req.body ?? {});
      const key = safeIdempotencyKey(req.headers["idempotency-key"]);
      const event = {
        id: `test:like:${key}`,
        type: "like" as const,
        actorName: "[TEST] Like",
        actorImage: null,
        count: parsed.count ?? 1,
        source: "test" as const,
        simulated: true,
        message: "Simulated like event — not a real YouTube like",
        createdAt: Date.now()
      };
      const queued = eventService.enqueue(event);
      pushState();
      res.status(queued ? 202 : 200).json({ ok: true, queued, event });
    }
  );

  app.post("/api/stats/reset", requireAdmin, (_req, res) => {
    const counters = youtube.currentCounters;
    resetStats();
    setLikeCount(counters.likeCount);
    setSubscriberCount(counters.subscriberCount);
    addActivity("warn", "Game statistics reset by dashboard user");
    pushState();
    broadcast({ type: "stats", stats: getStats() });
    res.json({ ok: true });
  });

  app.use("/uploads", express.static(config.uploadDir, { maxAge: "1h", fallthrough: false }));

  app.use("/api", (_req, res) => res.status(404).json({ error: "API route not found" }));

  const clientDist = path.resolve(config.serverRoot, "../client/dist");
  if (config.nodeEnv === "production" || fs.existsSync(path.join(clientDist, "index.html"))) {
    app.use(express.static(clientDist, { index: false, maxAge: "1h" }));
    app.get(["/", "/overlay", "/dashboard"], (_req, res) => {
      res.sendFile(path.join(clientDist, "index.html"));
    });
  }

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: "Invalid request", details: error.flatten() });
      return;
    }
    if (error instanceof multer.MulterError) {
      res.status(400).json({ error: error.message });
      return;
    }
    const message = error instanceof Error ? error.message : "Internal server error";
    logger.error({ err: message }, "Request failed");
    res.status(500).json({ error: message });
  });

  return app;
}

function testEventsAllowed(res: Response): boolean {
  const settings = getSettings();
  if (settings.mode === "production" && !config.allowTestEvents) {
    res.status(403).json({
      error: "Test events are disabled in production mode. Switch to Test mode or set ALLOW_TEST_EVENTS=true."
    });
    return false;
  }
  return true;
}

function safeIdempotencyKey(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return (raw && /^[a-zA-Z0-9_-]{8,100}$/.test(raw) ? raw : crypto.randomUUID());
}
