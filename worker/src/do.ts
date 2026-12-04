import { createDb } from "./db.js";
import { makeCrypto } from "./crypto.js";
import { createYouTube } from "./youtube.js";
import { createTikTok } from "./tiktok.js";
import type { AppSettings, ConnectionStatus, GameEvent, Stats } from "./types.js";
import { DEFAULT_SETTINGS } from "./types.js";

// Durable Object — single channel = single object named "crow-hunter".
// Replaces Express + ws + setInterval + node:sqlite.

export class CrowHunterDurableObject implements DurableObject {
  private db!: ReturnType<typeof createDb>;
  private crypto!: ReturnType<typeof makeCrypto>;
  private youtube!: ReturnType<typeof createYouTube>;
  private tiktok!: ReturnType<typeof createTikTok>;
  private initialized = false;

  // Queue state (replaces events.ts EventService)
  private activeId: string | null = null;
  private attempts = new Map<string, number>();
  private pendingAlarms = new Map<string, number>(); // kind -> dueAt
  private renderTimeoutAlarm: number | null = null; // timestamp for active event timeout

  // WebSocket rate limiting per connection
  private messageBudgets = new Map<string, { budget: number; id: string }>();

  constructor(
    private ctx: DurableObjectState,
    private env: Env,
  ) {
    // Block until tables exist — required for DO SQLite
    this.ctx.blockConcurrencyWhile(async () => {
      this.db = createDb(this.ctx.storage.sql);
      this.crypto = makeCrypto(this.env);
      // YouTube service needs db + env + callbacks that close over `this`
      this.youtube = createYouTube(this.db, this.env, {
        getAccessToken: async () => (await this.getTokens())?.access_token ?? null,
        setAccessToken: async (bundle) => this.saveTokens(bundle),
        enqueue: (e) => this.enqueue(e),
        addActivity: (lvl, msg) => this.db.addActivity(lvl, msg),
        scheduleAlarm: (delay, kind) => this.scheduleAlarm(kind, delay),
        cancelAlarms: async () => this.cancelAlarms(),
      });
      // Wire token accessors (YouTube needs to read/write sealed tokens)
      this.youtube.setTokenAccessors(
        () => this.getTokens(),
        (b) => this.saveTokens(b),
      );
      this.youtube.restoreFromDb();
      this.tiktok = createTikTok(this.db, this.env as unknown as Parameters<typeof createTikTok>[1], {
        getGiftMapping: () => this.db.getSettings(this.env.APP_MODE === "production" ? "production" : "test").giftMapping,
        enqueue: (e) => this.enqueue(e),
        addActivity: (lvl, msg) => this.db.addActivity(lvl, msg),
        scheduleAlarm: (delay, kind) => this.scheduleAlarm(kind, delay),
        cancelAlarms: async () => this.cancelAlarms(),
        db: this.db,
      });
      this.db.resetActiveEvents(); // pending any active from previous crash
      this.initialized = true;
      // ── Resume polling after deploy/restart ─────────────────────────
      // pendingAlarms is in-memory; after a deploy or DO eviction the
      // SQLite-persisted YouTube selection is still there but alarms are
      // gone. Re-schedule from durable state so banner/card don't go stale
      // and the connection survives across deploys without user clicks.
      const yt = this.youtube.getStatus();
      if (yt.stream) {
        await this.scheduleAlarm("chat", 800);
        await this.scheduleAlarm("stats", 2200);
        await this.scheduleAlarm("highWaterDecay", 60_000);
        this.db.addActivity("info", `Restored YouTube session across deploy: ${yt.channel?.title ?? "YouTube"} → ${yt.stream.title}`);
      } else if (yt.channel) {
        // No livestream selected — still verify OAuth and settle banner/card
        // from CONNECTING → CONNECTED so we don't hang forever with
        // lastPollAt:null. Polling itself requires a stream, so we just
        // verify the account and update lastPollAt.
        this.db.addActivity("info", `Restored YouTube account ${yt.channel.title} (no livestream selected yet)`);
        // Background verification — don't block DO init, but update state
        // so /api/state returns connected:true with a fresh lastPollAt.
        this.youtube.verify().then(() => {
          this.broadcast({ type: "state", state: this.getState() });
        }).catch((e) => {
          // Token may be expired — verify() already sets state/error
          try { this.db.addActivity("warn", `Restore verify failed: ${e instanceof Error ? e.message : String(e)}`); } catch {}
          this.broadcast({ type: "state", state: this.getState() });
        });
      }
      const tt = this.tiktok.getStatus();
      if (tt.username && tt.state !== "disconnected") {
        await this.scheduleAlarm("tiktokReconnect", 1200);
        this.db.addActivity("info", `Restored TikTok session @${tt.username} across deploy`);
      }
    });
  }

  // ── Token storage (encrypted via WebCrypto) ──────────────────────────

  private async getTokens(): Promise<{ access_token: string; refresh_token?: string; expiry_date?: number } | null> {
    const row = this.db.loadOAuth();
    if (!row) return null;
    try {
      const opened = await this.crypto.open(row.tokens);
      return JSON.parse(opened);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // Persisted tokens exist but can't be decrypted (key rotated/missing) — surface error
      try {
        this.db.addActivity("error", `Token decrypt failed: ${msg} — re-connect YouTube required`);
      } catch {}
      // eslint-disable-next-line no-console
      console.error("[do] getTokens decrypt failed:", msg);
      return null;
    }
  }

  private async saveTokens(bundle: Record<string, unknown>): Promise<void> {
    const sealed = await this.crypto.seal(JSON.stringify(bundle));
    // Need channel info from youtube — fetch if we have it
    const channel = this.youtube.getStatus().channel;
    this.db.saveOAuth(sealed, channel);
  }

  // ── Queue / EventService logic (DO version, uses alarms) ──────────────

  private enqueue(event: GameEvent): boolean {
    const inserted = this.db.insertEvent(event);
    if (!inserted) return false;
    const label = event.actorName ?? event.type;
    this.db.addActivity("info", `${event.simulated ? "[TEST] " : ""}${label}: ${event.type} ×${event.count} (${event.source})`);
    if (event.type === "subscriber" && !event.simulated) {
      this.db.setLastSubscriberName(event.actorName ?? "Subscriber count increased (identity unavailable)");
    }
    this.broadcastActivity();
    this.pump();
    return true;
  }

  private broadcastActivity() {
    this.broadcast({ type: "activity", activity: this.db.getActivity(100), recentEvents: this.db.getRecentEvents(100) });
  }

  private killsFor(event: GameEvent): number {
    return Math.max(1, event.count);
  }

  private pump() {
    if (this.activeId) return;
    if (this.ctx.getWebSockets().length === 0) return; // pending until renderer connects
    const next = this.db.getNextPendingEvent();
    if (!next) return;
    this.activeId = next.id;
    this.db.setEventStatus(next.id, "active");
    this.broadcast({
      type: "game:event",
      event: next,
      completedKills: this.db.getEliminationCount(next.id),
    });
    const kills = this.killsFor(next);
    const speed = this.db.getSettings(this.env.APP_MODE === "production" ? "production" : "test").animationSpeed;
    const timeout = Math.min(3_600_000, Math.max(20_000, (kills * 1800) / speed + 10_000));
    this.renderTimeoutAlarm = Date.now() + timeout;
    this.scheduleAlarm("renderTimeout", timeout);
  }

  private complete(eventId: string): boolean {
    if (eventId !== this.activeId) return false;
    this.activeId = null;
    this.renderTimeoutAlarm = null;
    this.attempts.delete(eventId);
    this.db.setEventStatus(eventId, "done");
    this.db.incrementEventsProcessed();
    this.db.addActivity("info", `Event completed: ${eventId}`);
    this.broadcastActivity();
    this.broadcast({ type: "stats", stats: this.db.getStats() });
    // 450ms pacing — schedule a short alarm instead of setTimeout
    this.scheduleAlarm("pump", 450);
    return true;
  }

  private async handleRenderTimeout() {
    if (!this.activeId) return;
    const eventId = this.activeId;
    const attempt = (this.attempts.get(eventId) ?? 0) + 1;
    this.attempts.set(eventId, attempt);
    this.activeId = null;
    this.renderTimeoutAlarm = null;
    if (attempt < 3 && this.ctx.getWebSockets().length > 0) {
      this.db.addActivity("warn", `Renderer timed out; retrying event ${eventId} (attempt ${attempt})`);
      this.db.setEventStatus(eventId, "pending");
      this.pump();
    } else {
      this.db.addActivity("error", `Event was not acknowledged by a renderer: ${eventId}`);
      this.db.setEventStatus(eventId, "failed");
      this.attempts.delete(eventId);
      this.pump();
    }
    this.broadcastActivity();
  }

  private handleClientCountChange() {
    const count = this.ctx.getWebSockets().length;
    if (count === 0 && this.activeId) {
      // Renderer disconnected mid-performance → return to queue, keep eliminations
      this.db.setEventStatus(this.activeId, "pending");
      this.activeId = null;
      this.renderTimeoutAlarm = null;
    }
    if (count > 0) this.pump();
  }

  // ── Alarm chain (replaces setTimeout / setInterval) ───────────────────
  // DO has single alarm; we multiplex by storing pendingAlarms map and
  // scheduling the earliest dueAt.

  private async scheduleAlarm(kind: string, delayMs: number) {
    const dueAt = Date.now() + delayMs;
    this.pendingAlarms.set(kind, dueAt);
    await this.rescheduleAlarm();
  }

  private async cancelAlarms() {
    this.pendingAlarms.clear();
    this.renderTimeoutAlarm = null;
    await this.ctx.storage.deleteAlarm();
  }

  private async rescheduleAlarm() {
    // Collect all due times: pendingAlarms + renderTimeout
    const times: number[] = [...this.pendingAlarms.values()];
    if (this.renderTimeoutAlarm) times.push(this.renderTimeoutAlarm);
    // Also prune-related alarm if polling active (youtube alarms are in pendingAlarms)
    if (times.length === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const nextDue = Math.min(...times);
    const delay = Math.max(0, nextDue - Date.now());
    // Cloudflare expects alarm in future; if already due, use 0 delay (immediate)
    await this.ctx.storage.setAlarm(Date.now() + delay);
  }

  async alarm() {
    const now = Date.now();

    // Check render timeout
    if (this.renderTimeoutAlarm && now >= this.renderTimeoutAlarm) {
      this.renderTimeoutAlarm = null;
      await this.handleRenderTimeout();
    }

    // Check pending alarms (chat, stats, pump, etc.)
    const dueKinds: string[] = [];
    for (const [kind, dueAt] of this.pendingAlarms) {
      if (now >= dueAt - 50) dueKinds.push(kind); // 50ms tolerance
    }
    for (const kind of dueKinds) this.pendingAlarms.delete(kind);

    for (const kind of dueKinds) {
      if (kind === "chat") {
        const delay = await this.youtube.handleChatAlarm();
        if (delay > 0) {
          if (this.youtube.getStatus().stream) await this.scheduleAlarm("chat", delay);
        }
      } else if (kind === "stats") {
        const delay = await this.youtube.handleStatsAlarm();
        if (delay > 0 && this.youtube.getStatus().stream) await this.scheduleAlarm("stats", delay);
      } else if (kind === "highWaterDecay") {
        const delay = await this.youtube.handleHighWaterDecay();
        if (delay > 0) await this.scheduleAlarm("highWaterDecay", delay);
      } else if (kind === "tiktokReconnect") {
        await this.tiktok.handleReconnectAlarm();
      } else if (kind === "pump") {
        this.pump();
      } else if (kind === "renderTimeout") {
        // already handled above
      }
    }

    // Reschedule if more alarms remain
    await this.rescheduleAlarm();

    // Periodic state push + prune (every alarm we also push state if needed)
    // For simplicity, always broadcast state after alarm handling
    this.broadcast({ type: "state", state: this.getState() });

    // Prune old data every ~6h — check last prune timestamp in storage
    const lastPrune = (await this.ctx.storage.get<number>("lastPrune")) ?? 0;
    if (now - lastPrune > 6 * 60 * 60 * 1000) {
      this.db.pruneOldData();
      await this.ctx.storage.put("lastPrune", now);
    }
  }

  // ── WebSocket hibernation ─────────────────────────────────────────────

  private broadcast(msg: unknown) {
    const payload = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {}
    }
  }

  private send(ws: WebSocket, msg: unknown) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {}
  }

  // ── HTTP routing — mirrors server/src/app.ts ─────────────────────────

  async fetch(request: Request): Promise<Response> {
    // Ensure initialized (blockConcurrencyWhile should have completed, but guard)
    if (!this.initialized) {
      await new Promise((r) => setTimeout(r, 50));
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    // ── WebSocket upgrade ───────────────────────────────────────────────
    if (path === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      // Accept with hibernation
      this.ctx.acceptWebSocket(server);
      // Initialize per-connection state via attachment
      const attachment = { id: crypto.randomUUID(), role: "unknown", budget: 100 };
      (server as unknown as { serializeAttachment: (a: unknown) => void }).serializeAttachment(attachment);

      // Send initial state (like server/src/realtime.ts)
      this.send(server, { type: "state", state: this.getState() });
      this.send(server, { type: "activity", activity: this.db.getActivity(100), recentEvents: this.db.getRecentEvents(100) });
      this.send(server, { type: "stats", stats: this.db.getStats() });
      // Notify queue that a renderer is now available
      this.handleClientCountChange();

      return new Response(null, { status: 101, webSocket: client });
    }

    // ── Helpers ─────────────────────────────────────────────────────────
    const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
      });

    const getAdminToken = () => this.env.ADMIN_TOKEN?.trim() ?? "";
    const isAdminRequired = () => Boolean(getAdminToken());
    const requireAdmin = (): Response | null => {
      const token = getAdminToken();
      if (!token) return null;
      const supplied = request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") ?? "";
      // timingSafeEqual not available in Workers — use simple compare but limit timing leak via constant-time-ish
      if (supplied.length !== token.length) return json({ error: "Dashboard authorization required", adminRequired: true }, 401);
      let mismatch = 0;
      for (let i = 0; i < token.length; i++) mismatch |= token.charCodeAt(i) ^ supplied.charCodeAt(i);
      if (mismatch !== 0) return json({ error: "Dashboard authorization required", adminRequired: true }, 401);
      return null;
    };

    const checkOrigin = (): Response | null => {
      if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) return null;
      const origin = request.headers.get("Origin");
      if (!origin) return null;
      // Allow same-origin and declared CORS origins; block cross-site mutations
      const allowed = new Set([
        ...(this.env.CORS_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
        this.env.APP_BASE_URL ?? "",
        this.env.FRONTEND_BASE_URL ?? "",
        new URL(request.url).origin,
      ]);
      if (!allowed.has(origin)) return json({ error: "Cross-origin mutation rejected" }, 403);
      return null;
    };

    const originCheck = checkOrigin();
    if (originCheck) return originCheck;

    try {

    const testEventsAllowed = (): boolean => {
      const settings = this.db.getSettings(this.env.APP_MODE === "production" ? "production" : "test");
      if (settings.mode === "production" && this.env.ALLOW_TEST_EVENTS !== "true") return false;
      return true;
    };

    const safeIdempotencyKey = (value: string | null): string => {
      return value && /^[a-zA-Z0-9_-]{8,100}$/.test(value) ? value : crypto.randomUUID();
    };

    // ── Public read-only routes (OBS overlay needs no auth) ────────────

    if (path === "/api/health" && method === "GET") {
      return json({ ok: true, timestamp: Date.now() });
    }

    if (path === "/api/state" && method === "GET") {
      return json(this.getState());
    }

    if (path === "/api/settings" && method === "GET") {
      return json(this.db.getSettings(this.env.APP_MODE === "production" ? "production" : "test"));
    }

    if (path === "/api/events" && method === "GET") {
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 100)));
      return json(this.db.getRecentEvents(limit));
    }

    if (path === "/api/activity" && method === "GET") {
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 100)));
      return json(this.db.getActivity(limit));
    }

    if (path === "/api/auth/status" && method === "GET") {
      return json(this.youtube.getStatus());
    }

    if (path === "/api/admin/verify" && method === "GET") {
      const guard = requireAdmin();
      if (guard) return guard;
      return json({ ok: true });
    }

    // ── Protected routes ────────────────────────────────────────────────

    // Live deployment uses /api/auth/google and /api/auth/google/callback (see fix brief) — support both
    if ((path === "/api/auth/url" || path === "/api/auth/google") && method === "GET") {
      const guard = requireAdmin();
      if (guard) return guard;
      try {
        return json({ url: this.youtube.createAuthUrl() });
      } catch (e) {
        return json({ error: errorMessage(e) }, 400);
      }
    }

    if ((path === "/api/auth/callback" || path === "/api/auth/google/callback") && method === "GET") {
      const code = url.searchParams.get("code") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const frontend = this.env.FRONTEND_BASE_URL ?? this.env.APP_BASE_URL ?? "/";
      if (!code || !state) {
        return Response.redirect(`${frontend.replace(/\/$/, "")}/dashboard?auth=error&message=Missing%20OAuth%20response`, 302);
      }
      try {
        await this.youtube.handleCallback(code, state);
        this.broadcast({ type: "state", state: this.getState() });
        return Response.redirect(`${frontend.replace(/\/$/, "")}/dashboard?auth=success`, 302);
      } catch (e) {
        const msg = errorMessage(e);
        return Response.redirect(`${frontend.replace(/\/$/, "")}/dashboard?auth=error&message=${encodeURIComponent(msg.slice(0, 300))}`, 302);
      }
    }

    if (path === "/api/auth/disconnect" && method === "POST") {
      const guard = requireAdmin();
      if (guard) return guard;
      await this.youtube.disconnect();
      this.broadcast({ type: "state", state: this.getState() });
      return json({ ok: true });
    }

    if (path === "/api/streams" && method === "GET") {
      const guard = requireAdmin();
      if (guard) return guard;
      try {
        return json(await this.youtube.listStreams());
      } catch (e) {
        return json({ error: errorMessage(e) }, 400);
      }
    }

    if (path === "/api/streams/select" && method === "POST") {
      const guard = requireAdmin();
      if (guard) return guard;
      try {
        const body = await request.json() as { broadcastId?: string };
        if (!body.broadcastId || typeof body.broadcastId !== "string" || body.broadcastId.length > 200) {
          return json({ error: "Invalid broadcastId" }, 400);
        }
        const stream = await this.youtube.selectStream(body.broadcastId);
        this.broadcast({ type: "state", state: this.getState() });
        return json(stream);
      } catch (e) {
        return json({ error: errorMessage(e) }, 400);
      }
    }

    if (path === "/api/streams/reconnect" && method === "POST") {
      const guard = requireAdmin();
      if (guard) return guard;
      try {
        await this.youtube.reconnect();
        this.broadcast({ type: "state", state: this.getState() });
        return json({ ok: true });
      } catch (e) {
        return json({ error: errorMessage(e) }, 400);
      }
    }

    if (path === "/api/streams/verify" && method === "POST") {
      const guard = requireAdmin();
      if (guard) return guard;
      try {
        const status = await this.youtube.verify();
        this.broadcast({ type: "state", state: this.getState() });
        return json(status);
      } catch (e) {
        return json({ error: errorMessage(e) }, 400);
      }
    }

    // Platform mode
    if (path === "/api/mode" && method === "POST") {
      const guard = requireAdmin();
      if (guard) return guard;
      try {
        const body = await request.json() as { platform?: string };
        const platform = body.platform as "youtube" | "tiktok";
        if (platform !== "youtube" && platform !== "tiktok") return json({ error: "Invalid platform" }, 400);
        const settings = this.db.updateSettings({ platform } as Partial<AppSettings>, this.env.APP_MODE === "production" ? "production" : "test");
        this.db.addActivity("info", `Platform switched to ${platform.toUpperCase()} mode`);
        this.broadcast({ type: "state", state: this.getState() });
        return json(settings);
      } catch (e) { return json({ error: errorMessage(e) }, 400); }
    }
    if (path === "/api/mode" && method === "GET") {
      const settings = this.db.getSettings(this.env.APP_MODE === "production" ? "production" : "test");
      return json({ platform: settings.platform });
    }
    if (path === "/api/tiktok/status" && method === "GET") {
      return json(this.tiktok.getStatus());
    }
    if (path === "/api/tiktok/connect" && method === "POST") {
      const guard = requireAdmin();
      if (guard) return guard;
      try {
        const body = await request.json() as { username?: string };
        const username = body.username?.trim();
        if (!username) return json({ error: "TikTok username required" }, 400);
        this.db.updateSettings({ platform: "tiktok", tiktokUsername: username } as Partial<AppSettings>, this.env.APP_MODE === "production" ? "production" : "test");
        await this.tiktok.connect(username);
        this.broadcast({ type: "state", state: this.getState() });
        return json(this.tiktok.getStatus());
      } catch (e) { return json({ error: errorMessage(e) }, 400); }
    }
    if (path === "/api/tiktok/disconnect" && method === "POST") {
      const guard = requireAdmin();
      if (guard) return guard;
      await this.tiktok.disconnectAndClear();
      this.broadcast({ type: "state", state: this.getState() });
      return json({ ok: true });
    }
    if (path === "/api/tiktok/test-gift" && method === "POST") {
      const guard = requireAdmin();
      if (guard) return guard;
      const rk = `rate:tiktoktest:${Date.now() >> 12}`;
      const c = ((await this.ctx.storage.get<number>(rk)) ?? 0) + 1;
      await this.ctx.storage.put(rk, c);
      if (c > 60) return json({ error: "Rate limit" }, 429);
      if (!testEventsAllowed()) return json({ error: "Test events are disabled in production mode." }, 403);
      const body = (await request.json().catch(() => ({}))) as { coins?: number; giftName?: string; sender?: string };
      const coins = Math.min(10000, Math.max(1, body.coins ?? 1));
      const giftName = (body.giftName?.trim() || "Rose").slice(0, 60);
      const sender = (body.sender?.trim() || "Test Gifter").slice(0, 60);
      let queued: boolean;
      try { queued = this.tiktok.simulateGift(coins, giftName, sender); } catch {
        const mp = this.db.getSettings(this.env.APP_MODE === "production" ? "production" : "test").giftMapping;
        const shots = mp.find((m) => coins >= m.minCoins && (m.maxCoins === null || coins <= m.maxCoins))?.shots ?? Math.max(1, coins);
        const ev: GameEvent = { id: `test:tiktok:gift:${crypto.randomUUID()}`, type: "gift", actorName: `[TEST] ${sender}`, actorImage: null, count: shots, source: "tiktok-gift-test", simulated: true, message: `[TEST] ${giftName} (${coins} coins) -> ${shots} shots`, createdAt: Date.now(), coinValue: coins, giftName };
        queued = this.enqueue(ev as GameEvent);
        this.db.addGiftStats(coins, `[TEST] ${sender}`, null);
      }
      this.broadcast({ type: "state", state: this.getState() });
      return json({ ok: true, queued }, queued ? 202 : 200);
    }

    if (path === "/api/settings" && method === "PUT") {
      const guard = requireAdmin();
      if (guard) return guard;
      try {
        const patch = (await request.json()) as Partial<AppSettings>;
        // Validate via simple checks (zod not in Worker by default — keep lightweight)
        const settings = this.db.updateSettings(patch, this.env.APP_MODE === "production" ? "production" : "test");
        this.db.addActivity("info", "Settings updated");
        this.broadcast({ type: "state", state: this.getState() });
        return json(settings);
      } catch (e) {
        return json({ error: errorMessage(e) }, 400);
      }
    }

    // Logo upload — R2 or DO blob fallback
    if (path === "/api/logo" && method === "POST") {
      const guard = requireAdmin();
      if (guard) return guard;
      // Rate limit: 20/min — simple counter in storage
      const rateKey = `rate:logo:${Date.now() >> 12}`; // ~68s bucket
      const count = ((await this.ctx.storage.get<number>(rateKey)) ?? 0) + 1;
      await this.ctx.storage.put(rateKey, count);
      if (count > 20) return json({ error: "Rate limit exceeded" }, 429);

      const form = await request.formData();
      const file = form.get("logo") as File | null;
      if (!file) return json({ error: "Upload a PNG, JPEG, WebP, or GIF image up to 5 MB" }, 400);
      const allowed = ["image/png", "image/jpeg", "image/webp", "image/gif"];
      if (!allowed.includes(file.type)) return json({ error: "Invalid image type" }, 400);
      if (file.size > 5 * 1024 * 1024) return json({ error: "File too large (max 5 MB)" }, 400);

      const ext = (file.name.split(".").pop() ?? "png").toLowerCase().replace(/[^a-z0-9]/g, "");
      const filename = `channel-logo-${Date.now()}-${randomHex(5)}.${ext}`;
      const buffer = new Uint8Array(await file.arrayBuffer());

      // Store in R2 if available, else in DO
      if (this.env.LOGO_BUCKET) {
        await this.env.LOGO_BUCKET.put(filename, buffer, { httpMetadata: { contentType: file.type } });
      } else {
        // Fallback: store as base64 in DO storage
        await this.ctx.storage.put(`logo:${filename}`, btoa(String.fromCharCode(...buffer)));
        await this.ctx.storage.put(`logo:meta:${filename}`, { contentType: file.type });
      }

      const prev = this.db.getSettings(this.env.APP_MODE === "production" ? "production" : "test");
      if (prev.logoPath) {
        // Delete old
        if (this.env.LOGO_BUCKET) {
          await this.env.LOGO_BUCKET.delete(prev.logoPath);
        } else {
          await this.ctx.storage.delete(`logo:${prev.logoPath}`);
          await this.ctx.storage.delete(`logo:meta:${prev.logoPath}`);
        }
      }
      const settings = this.db.updateSettings({ logoPath: filename, logoOriginalName: file.name.slice(0, 255) }, this.env.APP_MODE === "production" ? "production" : "test");
      this.db.addActivity("info", `Channel logo uploaded: ${file.name}`);
      this.broadcast({ type: "state", state: this.getState() });
      return json(settings);
    }

    if (path === "/api/logo" && method === "DELETE") {
      const guard = requireAdmin();
      if (guard) return guard;
      const prev = this.db.getSettings(this.env.APP_MODE === "production" ? "production" : "test");
      if (prev.logoPath) {
        if (this.env.LOGO_BUCKET) {
          await this.env.LOGO_BUCKET.delete(prev.logoPath);
        } else {
          await this.ctx.storage.delete(`logo:${prev.logoPath}`);
          await this.ctx.storage.delete(`logo:meta:${prev.logoPath}`);
        }
      }
      const settings = this.db.updateSettings({ logoPath: null, logoOriginalName: null }, this.env.APP_MODE === "production" ? "production" : "test");
      this.db.addActivity("info", "Channel logo removed");
      this.broadcast({ type: "state", state: this.getState() });
      return json(settings);
    }

    if (path === "/api/test/subscriber" && method === "POST") {
      const guard = requireAdmin();
      if (guard) return guard;
      // Rate limit 60/min
      const rk = `rate:testsub:${Date.now() >> 12}`;
      const c = ((await this.ctx.storage.get<number>(rk)) ?? 0) + 1;
      await this.ctx.storage.put(rk, c);
      if (c > 60) return json({ error: "Rate limit" }, 429);
      if (!testEventsAllowed()) return json({ error: "Test events are disabled in production mode. Switch to Test mode or set ALLOW_TEST_EVENTS=true." }, 403);
      const body = (await request.json().catch(() => ({}))) as { name?: string };
      const key = safeIdempotencyKey(request.headers.get("Idempotency-Key"));
      const displayName = `[TEST] ${body.name?.trim() || "Test Subscriber"}`;
      const event: GameEvent = {
        id: `test:subscriber:${key}`,
        type: "subscriber",
        actorName: displayName,
        actorImage: null,
        count: 1,
        source: "test",
        simulated: true,
        message: "Simulated subscriber event — not a real YouTube subscription",
        createdAt: Date.now(),
      };
      const queued = this.enqueue(event);
      this.broadcast({ type: "state", state: this.getState() });
      return json({ ok: true, queued, event }, queued ? 202 : 200);
    }

    if (path === "/api/test/like" && method === "POST") {
      const guard = requireAdmin();
      if (guard) return guard;
      const rk = `rate:testlike:${Date.now() >> 12}`;
      const c = ((await this.ctx.storage.get<number>(rk)) ?? 0) + 1;
      await this.ctx.storage.put(rk, c);
      if (c > 120) return json({ error: "Rate limit" }, 429);
      if (!testEventsAllowed()) return json({ error: "Test events are disabled in production mode. Switch to Test mode or set ALLOW_TEST_EVENTS=true." }, 403);
      const body = (await request.json().catch(() => ({}))) as { count?: number };
      const key = safeIdempotencyKey(request.headers.get("Idempotency-Key"));
      const event: GameEvent = {
        id: `test:like:${key}`,
        type: "like",
        actorName: "[TEST] Like",
        actorImage: null,
        count: Math.min(100, Math.max(1, body.count ?? 1)),
        source: "test",
        simulated: true,
        message: "Simulated like event — not a real YouTube like",
        createdAt: Date.now(),
      };
      const queued = this.enqueue(event);
      this.broadcast({ type: "state", state: this.getState() });
      return json({ ok: true, queued, event }, queued ? 202 : 200);
    }

    if (path === "/api/stats/reset" && method === "POST") {
      const guard = requireAdmin();
      if (guard) return guard;
      const counters = this.youtube.currentCounters;
      this.db.resetStats();
      this.db.setLikeCount(counters.likeCount);
      this.db.setSubscriberCount(counters.subscriberCount);
      this.db.addActivity("warn", "Game statistics reset by dashboard user");
      this.broadcast({ type: "state", state: this.getState() });
      this.broadcast({ type: "stats", stats: this.db.getStats() });
      return json({ ok: true });
    }

    if (path.startsWith("/uploads/") && method === "GET") {
      const filename = path.slice("/uploads/".length);
      if (!filename || filename.includes("..") || filename.includes("/")) return json({ error: "Not found" }, 404);
      if (this.env.LOGO_BUCKET) {
        const obj = await this.env.LOGO_BUCKET.get(filename);
        if (!obj) return json({ error: "Not found" }, 404);
        return new Response(obj.body, {
          headers: {
            "Content-Type": obj.httpMetadata?.contentType ?? "image/png",
            "Cache-Control": "public, max-age=3600",
          },
        });
      } else {
        const b64 = await this.ctx.storage.get<string>(`logo:${filename}`);
        const meta = await this.ctx.storage.get<{ contentType: string }>(`logo:meta:${filename}`);
        if (!b64) return json({ error: "Not found" }, 404);
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        return new Response(bytes, {
          headers: {
            "Content-Type": meta?.contentType ?? "image/png",
            "Cache-Control": "public, max-age=3600",
          },
        });
      }
    }

    // Fallthrough for SPA — let Worker handle static assets
    return new Response(null, { status: 404 });
    } catch (e) {
      // Never let a DO SQL “no results” bubble as Worker 1101 — surface as JSON 500 so logs have stack
      const msg = e instanceof Error ? e.message : String(e);
      const stack = e instanceof Error ? (e.stack ?? "") : "";
      try { this.db?.addActivity?.("error", `DO request failed ${path}: ${msg}`); } catch {}
      // eslint-disable-next-line no-console
      console.error(`DO fetch ${path} failed:`, msg, stack);
      return json({ error: `DO error: ${msg}` }, 500);
    }
  }

  // ── WebSocket hibernation handlers ───────────────────────────────────

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      return;
    }
    const msg = decoded as { type?: string; eventId?: string; eliminationId?: string; role?: string };
    // Rate limit: 100 messages per 30s per connection (reset via alarm)
    const attachment = (ws as unknown as { deserializeAttachment: () => { id: string; role: string; budget: number } }).deserializeAttachment?.() ?? { id: "unknown", role: "unknown", budget: 100 };
    attachment.budget -= 1;
    if (attachment.budget < 0) return;
    (ws as unknown as { serializeAttachment: (a: unknown) => void }).serializeAttachment(attachment);

    if (msg.type === "hello" && (msg.role === "overlay" || msg.role === "dashboard")) {
      attachment.role = msg.role;
      (ws as unknown as { serializeAttachment: (a: unknown) => void }).serializeAttachment(attachment);
      return;
    }
    if (msg.type === "event:complete" && typeof msg.eventId === "string") {
      this.complete(msg.eventId);
      return;
    }
    if (msg.type === "crow:eliminated" && typeof msg.eventId === "string" && typeof msg.eliminationId === "string") {
      if (this.db.recordElimination(msg.eliminationId, msg.eventId)) {
        this.broadcast({ type: "stats", stats: this.db.getStats() });
      }
      return;
    }
    if (msg.type === "ping") {
      try {
        ws.send(JSON.stringify({ type: "pong", at: Date.now() }));
      } catch {}
    }
  }

  async webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean) {
    ws.close();
    this.handleClientCountChange();
  }

  async webSocketError(ws: WebSocket, _error: unknown) {
    try {
      ws.close();
    } catch {}
    this.handleClientCountChange();
  }

  // ── State helper ──────────────────────────────────────────────────────

  private getState() {
    return {
      settings: this.db.getSettings(this.env.APP_MODE === "production" ? "production" : "test"),
      stats: this.db.getStats(),
      connection: this.youtube.getStatus(),
      tiktok: this.tiktok.getStatus(),
      queueDepth: this.db.getQueueDepth(),
      recentEvents: this.db.getRecentEvents(100),
      activity: this.db.getActivity(100),
      security: { adminRequired: Boolean(this.env.ADMIN_TOKEN?.trim()) },
      testEventsAllowed: (() => {
        const s = this.db.getSettings(this.env.APP_MODE === "production" ? "production" : "test");
        return s.mode === "test" || this.env.ALLOW_TEST_EVENTS === "true";
      })(),
      serverTime: Date.now(),
    };
  }

  private testEventsAllowed(): boolean {
    const s = this.db.getSettings(this.env.APP_MODE === "production" ? "production" : "test");
    return s.mode === "test" || this.env.ALLOW_TEST_EVENTS === "true";
  }
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function safeIdempotencyKey(v: string | null): string {
  return v && /^[a-zA-Z0-9_-]{8,100}$/.test(v) ? v : crypto.randomUUID();
}

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Env shape for wrangler
interface Env {
  CROW_HUNTER_DO: DurableObjectNamespace;
  LOGO_BUCKET?: R2Bucket;
  ASSETS?: Fetcher;
  APP_BASE_URL?: string;
  FRONTEND_BASE_URL?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REDIRECT_URI?: string;
  TOKEN_ENCRYPTION_KEY?: string;
  ADMIN_TOKEN?: string;
  APP_MODE?: string;
  ALLOW_TEST_EVENTS?: string;
  CORS_ORIGINS?: string;
}
