// DO SQLite helpers — same schema as server/src/db.ts, using ctx.storage.sql.
// All queries run inside the DO's single-threaded context, so no WAL races.

import type { AppSettings, GameEvent, GiftMappingEntry, Stats, StreamInfo } from "./types.js";
import { DEFAULT_GIFT_MAPPING } from "./types.js";
import { DEFAULT_SETTINGS } from "./types.js";

export interface StoredStreamState {
  broadcastId: string;
  videoId: string;
  liveChatId: string;
  likeCount: number | null;
  subscriberCount: number | null;
  pageToken: string | null;
  generation: number;
}

export interface ConnectionChannel {
  id: string;
  title: string;
  thumbnailUrl: string | null;
}

// Cloudflare DO SQLite: `cursor.one()` throws "Expected exactly one result from SQL query, but got no results."
// when 0 rows — casting `as T|undefined` does NOT prevent the throw. Every singleton lookup must be tolerant.
function tryOne<T>(cursor: { one(): T }): T | undefined {
  try {
    return cursor.one();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("Expected exactly one result") || msg.includes("got no results")) return undefined;
    throw e;
  }
}

export function createDb(sql: SqlStorage) {
  // Initial schema — idempotent
  sql.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      actor_name TEXT,
      actor_image TEXT,
      count INTEGER NOT NULL DEFAULT 1,
      source TEXT NOT NULL,
      simulated INTEGER NOT NULL DEFAULT 0,
      message TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      completed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_events_status_created ON events(status, created_at);
    CREATE TABLE IF NOT EXISTS activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_tokens (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      tokens TEXT NOT NULL,
      channel_json TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tiktok_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      username TEXT,
      room_id TEXT,
      state TEXT NOT NULL DEFAULT 'disconnected',
      last_error TEXT,
      reconnect_attempt INTEGER NOT NULL DEFAULT 0,
      viewer_count INTEGER,
      last_event_at INTEGER,
      is_live INTEGER
    );
    CREATE TABLE IF NOT EXISTS stream_state (
      broadcast_id TEXT PRIMARY KEY,
      video_id TEXT NOT NULL,
      live_chat_id TEXT NOT NULL,
      like_count INTEGER,
      subscriber_count INTEGER,
      page_token TEXT,
      generation INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stats (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS processed_eliminations (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_states (
      state TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
  `);

  // Lightweight migration
  try {
    sql.exec(`ALTER TABLE stream_state ADD COLUMN generation INTEGER NOT NULL DEFAULT 0`);
  } catch {
    // already exists — DO SQLite throws on duplicate column
  }
  // Dual-platform migrations
  try { sql.exec("ALTER TABLE events ADD COLUMN extra_json TEXT"); } catch {}
  try { sql.exec("ALTER TABLE events ADD COLUMN coin_value INTEGER"); } catch {}
  try { sql.exec("ALTER TABLE events ADD COLUMN gift_name TEXT"); } catch {}
  try { sql.exec("ALTER TABLE stats ADD COLUMN gifts_total INTEGER NOT NULL DEFAULT 0"); } catch {}
  try { sql.exec("ALTER TABLE stats ADD COLUMN gifts_total_coins INTEGER NOT NULL DEFAULT 0"); } catch {}
  try { sql.exec("ALTER TABLE stats ADD COLUMN combo INTEGER NOT NULL DEFAULT 0"); } catch {}
  try { sql.exec("ALTER TABLE stats ADD COLUMN combo_expires_at INTEGER"); } catch {}
  try { sql.exec("ALTER TABLE stats ADD COLUMN boss_progress INTEGER NOT NULL DEFAULT 0"); } catch {}
  try { sql.exec("ALTER TABLE stats ADD COLUMN level INTEGER NOT NULL DEFAULT 1"); } catch {}
  try { sql.exec("ALTER TABLE stats ADD COLUMN gifts_this_level INTEGER NOT NULL DEFAULT 0"); } catch {}
  try { sql.exec("ALTER TABLE stats ADD COLUMN top_gifter_name TEXT"); } catch {}
  try { sql.exec("ALTER TABLE stats ADD COLUMN top_gifter_avatar TEXT"); } catch {}
  try { sql.exec("ALTER TABLE stats ADD COLUMN top_gifter_coins INTEGER NOT NULL DEFAULT 0"); } catch {}
  try { sql.exec("ALTER TABLE stats ADD COLUMN high_water_sub INTEGER"); } catch {}
  try { sql.exec("ALTER TABLE stats ADD COLUMN high_water_like INTEGER"); } catch {}
  try { sql.exec("ALTER TABLE stats ADD COLUMN high_water_sub_updated_at INTEGER"); } catch {}
  try { sql.exec("ALTER TABLE stats ADD COLUMN high_water_like_updated_at INTEGER"); } catch {}
  try { sql.exec("CREATE TABLE IF NOT EXISTS gifter_totals (name TEXT PRIMARY KEY, coins INTEGER NOT NULL DEFAULT 0, avatar TEXT)"); } catch {}
  try { sql.exec("CREATE TABLE IF NOT EXISTS tiktok_state (id INTEGER PRIMARY KEY CHECK (id = 1), username TEXT, room_id TEXT, state TEXT NOT NULL DEFAULT 'disconnected', last_error TEXT, reconnect_attempt INTEGER NOT NULL DEFAULT 0, viewer_count INTEGER, last_event_at INTEGER, is_live INTEGER)"); } catch {}

  return {
    sql,

    // ── settings ──────────────────────────────────────────────────────
    getSettings(appMode: "test" | "production"): AppSettings {
      const result: AppSettings = { ...DEFAULT_SETTINGS, mode: appMode };
      for (const key of Object.keys(result) as (keyof AppSettings)[]) {
        const row = tryOne(sql.exec(`SELECT value FROM settings WHERE key = ?`, key) as unknown as { one(): { value: string } });
        if (!row) continue;
        try {
          (result as unknown as Record<string, unknown>)[key] = JSON.parse(row.value);
        } catch {}
      }
      return result;
    },

    updateSettings(patch: Partial<AppSettings>, appMode: "test" | "production"): AppSettings {
      const current = this.getSettings(appMode);
      const next = { ...current, ...patch };
      for (const [key, value] of Object.entries(patch)) {
        sql.exec(`INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, JSON.stringify(value));
      }
      return next;
    },

    // ── events ────────────────────────────────────────────────────────
    insertEvent(event: GameEvent): boolean {
      try {
        const cursor = sql.exec(
          `INSERT OR IGNORE INTO events
           (id, type, actor_name, actor_image, count, source, simulated, message, status, created_at, extra_json, coin_value, gift_name)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
          event.id, event.type, event.actorName, event.actorImage, event.count, event.source, event.simulated ? 1 : 0, event.message, event.createdAt,
          event.extra ? JSON.stringify(event.extra) : (event.coinValue != null || event.giftName ? JSON.stringify({ coinValue: event.coinValue, giftName: event.giftName, giftImageUrl: event.giftImageUrl, comboCount: event.comboCount }) : null),
          event.coinValue ?? null, event.giftName ?? null,
        );
        return cursor.rowsWritten > 0;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes("no such column") || msg.includes("has no column")) {
          const cursor = sql.exec(`INSERT OR IGNORE INTO events (id, type, actor_name, actor_image, count, source, simulated, message, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`, event.id, event.type, event.actorName, event.actorImage, event.count, event.source, event.simulated ? 1 : 0, event.message, event.createdAt);
          return cursor.rowsWritten > 0;
        }
        throw e;
      }
    },

    getNextPendingEvent(): GameEvent | null {
      const row = tryOne(
        sql.exec(`SELECT * FROM events WHERE status = 'pending' ORDER BY created_at ASC, rowid ASC LIMIT 1`) as unknown as { one(): GameEventRow & { status: string } },
      );
      return row ? rowToEvent(row) : null;
    },

    getRecentEvents(limit = 100): (GameEvent & { status: string })[] {
      const rows = sql.exec(`SELECT * FROM events ORDER BY created_at DESC, rowid DESC LIMIT ?`, limit).toArray() as unknown as (GameEventRow & { status: string })[];
      return rows.map((r) => ({ ...rowToEvent(r), status: r.status }));
    },

    getEvent(id: string): (GameEvent & { status: string }) | null {
      const row = tryOne(sql.exec(`SELECT * FROM events WHERE id = ?`, id) as unknown as { one(): GameEventRow & { status: string } });
      return row ? { ...rowToEvent(row), status: row.status } : null;
    },

    addGiftStats(coins: number, gifterName: string, avatar: string | null): void {
      const now = Date.now();
      try {
        const settings = this.getSettings("production");
        const bossEvery = settings.bossEvery ?? 25;
        const levelThreshold = settings.levelThreshold ?? 50;
        const comboWindowMs = settings.comboWindowMs ?? 6000;
        const prevCombo = Number(this.getStatRaw("combo") ?? 0);
        const prevExpires = this.getStatRaw("comboExpiresAt") ? Number(this.getStatRaw("comboExpiresAt")) : null;
        const combo = prevExpires && now < prevExpires ? prevCombo + 1 : 1;
        const newExpiresAt = now + comboWindowMs;
        let bossProgress = Number(this.getStatRaw("bossProgress") ?? 0) + 1;
        if (bossProgress >= bossEvery) bossProgress = 0;
        let giftsThisLevel = Number(this.getStatRaw("giftsThisLevel") ?? 0) + 1;
        let level = Number(this.getStatRaw("level") ?? 1) || 1;
        if (giftsThisLevel >= levelThreshold) { level += 1; giftsThisLevel = 0; }
        const newGiftsTotal = Number(this.getStatRaw("giftsTotal") ?? 0) + 1;
        const newCoins = Number(this.getStatRaw("giftsTotalCoins") ?? 0) + coins;
        if (gifterName) {
          try { sql.exec("INSERT INTO gifter_totals (name, coins, avatar) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET coins = coins + excluded.coins, avatar = COALESCE(excluded.avatar, gifter_totals.avatar)", gifterName, coins, avatar); } catch {}
        }
        let topRow: { name?: string; coins?: number; avatar?: string } | undefined;
        try { topRow = (sql.exec("SELECT name, coins, avatar FROM gifter_totals ORDER BY coins DESC LIMIT 1").toArray()[0] as { name?: string; coins?: number; avatar?: string } | undefined); } catch {}
        this.setStat("giftsTotal", newGiftsTotal);
        this.setStat("giftsTotalCoins", newCoins);
        this.setStat("combo", combo);
        this.setStat("comboExpiresAt", newExpiresAt);
        this.setStat("bossProgress", bossProgress);
        this.setStat("level", level);
        this.setStat("giftsThisLevel", giftsThisLevel);
        if (topRow?.name) {
          this.setStat("topGifterName", topRow.name);
          this.setStat("topGifterAvatar", topRow.avatar ?? avatar ?? "");
          this.setStat("topGifterCoins", Number(topRow.coins ?? coins));
        } else if (gifterName) {
          this.setStat("topGifterName", gifterName);
          this.setStat("topGifterAvatar", avatar ?? "");
          this.setStat("topGifterCoins", coins);
        }
      } catch (e) { console.warn("addGiftStats failed", e); }
    },

    getHighWater(kind: "sub" | "like"): { value: number | null; updatedAt: number | null } {
      try {
        const v = this.getStatRaw(kind === "sub" ? "highWaterSub" : "highWaterLike");
        const t = this.getStatRaw(kind === "sub" ? "highWaterSubUpdatedAt" : "highWaterLikeUpdatedAt");
        return { value: v == null ? null : Number(v), updatedAt: t == null ? null : Number(t) };
      } catch { return { value: null, updatedAt: null }; }
    },

    setHighWater(kind: "sub" | "like", value: number | null): void {
      const k = kind === "sub" ? "highWaterSub" : "highWaterLike";
      const tk = kind === "sub" ? "highWaterSubUpdatedAt" : "highWaterLikeUpdatedAt";
      this.setStat(k, value);
      this.setStat(tk, Date.now());
    },

    decayHighWaterIfNeeded(kind: "sub" | "like", current: number | null): void {
      const hw = this.getHighWater(kind);
      if (hw.value === null || hw.updatedAt === null) return;
      const elapsed = Date.now() - hw.updatedAt;
      if (elapsed < 60_000) return;
      const steps = Math.floor(elapsed / 60_000);
      const floor = current != null ? current : 0;
      const decayed = Math.max(floor, hw.value - steps);
      const k = kind === "sub" ? "highWaterSub" : "highWaterLike";
      const tk = kind === "sub" ? "highWaterSubUpdatedAt" : "highWaterLikeUpdatedAt";
      if (decayed !== hw.value) this.setStat(k, decayed);
      this.setStat(tk, Date.now());
    },

    getTikTokState(): { username: string | null; roomId: string | null; state: string; lastError: string | null; reconnectAttempt: number; viewerCount: number | null; lastEventAt: number | null; isLive: boolean | null } | null {
      try {
        const row = sql.exec("SELECT * FROM tiktok_state WHERE id = 1").toArray()[0] as Record<string, unknown> | undefined;
        if (!row) return null;
        return {
          username: (row.username as string | null) ?? null,
          roomId: (row.room_id as string | null) ?? null,
          state: (row.state as string) ?? "disconnected",
          lastError: (row.last_error as string | null) ?? null,
          reconnectAttempt: Number(row.reconnect_attempt ?? 0),
          viewerCount: row.viewer_count != null ? Number(row.viewer_count) : null,
          lastEventAt: row.last_event_at != null ? Number(row.last_event_at) : null,
          isLive: row.is_live != null ? Boolean(row.is_live) : null,
        };
      } catch { return null; }
    },

    saveTikTokState(s: { username: string | null; roomId: string | null; state: string; lastError: string | null; reconnectAttempt: number; viewerCount: number | null; lastEventAt: number | null; isLive: boolean | null }): void {
      try {
        sql.exec("INSERT INTO tiktok_state (id, username, room_id, state, last_error, reconnect_attempt, viewer_count, last_event_at, is_live) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET username=excluded.username, room_id=excluded.room_id, state=excluded.state, last_error=excluded.last_error, reconnect_attempt=excluded.reconnect_attempt, viewer_count=excluded.viewer_count, last_event_at=excluded.last_event_at, is_live=excluded.is_live",
          s.username, s.roomId, s.state, s.lastError, s.reconnectAttempt, s.viewerCount, s.lastEventAt, s.isLive ? 1 : s.isLive === null ? null : 0);
      } catch {}
    },

    clearTikTokState(): void {
      try { sql.exec("DELETE FROM tiktok_state WHERE id = 1"); } catch {}
    },

    getTopGifter(): { name: string; coins: number; avatar: string | null } | null {
      try {
        const row = sql.exec("SELECT name, coins, avatar FROM gifter_totals ORDER BY coins DESC LIMIT 1").toArray()[0] as { name?: string; coins?: number; avatar?: string } | undefined;
        if (!row?.name) return null;
        return { name: row.name, coins: Number(row.coins ?? 0), avatar: row.avatar ?? null };
      } catch { return null; }
    },

    getStatRaw(key: string): string | null {
      const row = tryOne(sql.exec("SELECT value FROM stats WHERE key = ?", key) as unknown as { one(): { value: string } });
      return row?.value ?? null;
    },

    getQueueDepth(): number {
      const row = tryOne(sql.exec(`SELECT COUNT(*) AS count FROM events WHERE status IN ('pending', 'active')`) as unknown as { one(): { count: number } });
      if (!row) return 0;
      return Number(row.count);
    },

    setEventStatus(id: string, status: "pending" | "active" | "done" | "failed") {
      sql.exec(`UPDATE events SET status = ?, completed_at = ? WHERE id = ?`, status, status === "done" ? Date.now() : null, id);
    },

    resetActiveEvents() {
      sql.exec(`UPDATE events SET status = 'pending' WHERE status = 'active'`);
    },

    // ── activity ──────────────────────────────────────────────────────
    addActivity(level: "info" | "warn" | "error", message: string) {
      sql.exec(`INSERT INTO activity(level, message, created_at) VALUES(?, ?, ?)`, level, message.slice(0, 1000), Date.now());
      sql.exec(`DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity ORDER BY id DESC LIMIT 500)`);
    },

    getActivity(limit = 100) {
      const rows = sql.exec(`SELECT id, level, message, created_at FROM activity ORDER BY id DESC LIMIT ?`, limit).toArray() as {
        id: number;
        level: string;
        message: string;
        created_at: number;
      }[];
      return rows.map((r) => ({ id: r.id, level: r.level, message: r.message, createdAt: r.created_at }));
    },

    // ── stats ─────────────────────────────────────────────────────────
    getStats(): Stats {
      const stat = (key: string): string | null => {
        const row = tryOne(sql.exec(`SELECT value FROM stats WHERE key = ?`, key) as unknown as { one(): { value: string } });
        return row?.value ?? null;
      };
      const num = (key: string, fallback = 0): number => {
        const v = stat(key);
        return v === null ? fallback : Number(v);
      };
      const subscriber = stat("subscriberCount");
      const likes = stat("likeCount");
      const comboExpiresAt = stat("comboExpiresAt") ? Number(stat("comboExpiresAt")) : null;
      const combo = comboExpiresAt && comboExpiresAt < Date.now() ? 0 : num("combo", 0);
      const hwSub = stat("highWaterSub");
      const hwLike = stat("highWaterLike");
      return {
        crowsEliminated: num("crowsEliminated"),
        subscriberCount: subscriber === null ? null : Number(subscriber),
        likeCount: likes === null ? null : Number(likes),
        eventsProcessed: num("eventsProcessed"),
        lastSubscriberName: stat("lastSubscriberName"),
        giftsTotal: num("giftsTotal", 0),
        giftsTotalCoins: num("giftsTotalCoins", 0),
        combo,
        comboExpiresAt,
        bossProgress: num("bossProgress", 0),
        level: num("level", 1) || 1,
        giftsThisLevel: num("giftsThisLevel", 0),
        topGifter: stat("topGifterName") ? { name: stat("topGifterName")!, avatar: stat("topGifterAvatar"), coins: num("topGifterCoins", 0) } : null,
        highWaterSub: hwSub == null ? null : Number(hwSub),
        highWaterLike: hwLike == null ? null : Number(hwLike),
      };
    },

    setStat(key: string, value: string | number | null) {
      if (value === null) {
        sql.exec(`DELETE FROM stats WHERE key = ?`, key);
        return;
      }
      sql.exec(`INSERT INTO stats(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, String(value));
    },

    setLikeCount(count: number | null) {
      this.setStat("likeCount", count);
    },

    setSubscriberCount(count: number | null) {
      this.setStat("subscriberCount", count);
    },

    setLastSubscriberName(name: string | null) {
      this.setStat("lastSubscriberName", name);
    },

    incrementCrows(count = 1) {
      const cur = this.getStats().crowsEliminated;
      this.setStat("crowsEliminated", cur + count);
    },

    incrementEventsProcessed() {
      const cur = this.getStats().eventsProcessed;
      this.setStat("eventsProcessed", cur + 1);
    },

    resetStats() {
      sql.exec(`DELETE FROM stats WHERE key IN ('crowsEliminated', 'eventsProcessed', 'lastSubscriberName', 'giftsTotal', 'giftsTotalCoins', 'combo', 'comboExpiresAt', 'bossProgress', 'level', 'giftsThisLevel', 'topGifterName', 'topGifterAvatar', 'topGifterCoins')`);
      try { sql.exec(`DELETE FROM gifter_totals`); } catch {}
      sql.exec(`DELETE FROM processed_eliminations`);
    },

    getEliminationCount(eventId: string): number {
      const row = tryOne(sql.exec(`SELECT COUNT(*) AS count FROM processed_eliminations WHERE event_id = ?`, eventId) as unknown as { one(): { count: number } });
      if (!row) return 0;
      return Number(row.count);
    },

    recordElimination(id: string, eventId: string): boolean {
      const cursor = sql.exec(`INSERT OR IGNORE INTO processed_eliminations(id, event_id, created_at) VALUES(?, ?, ?)`, id, eventId, Date.now());
      if (cursor.rowsWritten > 0) {
        this.incrementCrows(1);
        return true;
      }
      return false;
    },

    // ── stream_state / oauth ──────────────────────────────────────────
    getStreamState(broadcastId: string): StoredStreamState | null {
      const row = tryOne(sql.exec(`SELECT * FROM stream_state WHERE broadcast_id = ?`, broadcastId) as unknown as { one(): Record<string, unknown> });
      if (!row) return null;
      return {
        broadcastId: String(row.broadcast_id),
        videoId: String(row.video_id),
        liveChatId: String(row.live_chat_id),
        likeCount: row.like_count === null ? null : Number(row.like_count),
        subscriberCount: row.subscriber_count === null ? null : Number(row.subscriber_count),
        pageToken: row.page_token === null ? null : String(row.page_token),
        generation: row.generation === undefined ? 0 : Number(row.generation),
      };
    },

    saveStreamState(state: StoredStreamState) {
      sql.exec(
        `INSERT INTO stream_state
          (broadcast_id, video_id, live_chat_id, like_count, subscriber_count, page_token, generation, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(broadcast_id) DO UPDATE SET
          video_id = excluded.video_id,
          live_chat_id = excluded.live_chat_id,
          like_count = excluded.like_count,
          subscriber_count = excluded.subscriber_count,
          page_token = excluded.page_token,
          generation = excluded.generation,
          updated_at = excluded.updated_at`,
        state.broadcastId,
        state.videoId,
        state.liveChatId,
        state.likeCount,
        state.subscriberCount,
        state.pageToken,
        state.generation ?? 0,
        Date.now(),
      );
    },

    saveOAuth(tokens: string, channel: unknown) {
      sql.exec(
        `INSERT INTO oauth_tokens(id, tokens, channel_json, updated_at) VALUES(1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET tokens = excluded.tokens,
           channel_json = excluded.channel_json, updated_at = excluded.updated_at`,
        tokens,
        channel ? JSON.stringify(channel) : null,
        Date.now(),
      );
    },

    loadOAuth(): { tokens: string; channel: ConnectionChannel | null } | null {
      const row = tryOne(sql.exec(`SELECT tokens, channel_json FROM oauth_tokens WHERE id = 1`) as unknown as { one(): { tokens: string; channel_json: string | null } });
      if (!row) return null;
      return { tokens: row.tokens, channel: row.channel_json ? JSON.parse(row.channel_json) : null };
    },

    clearOAuth() {
      sql.exec(`DELETE FROM oauth_tokens`);
    },

    updateOAuthChannel(channel: unknown) {
      const json = channel ? JSON.stringify(channel) : null;
      sql.exec(`UPDATE oauth_tokens SET channel_json = ?, updated_at = ? WHERE id = 1`, json, Date.now());
    },

    saveSelectedStream(stream: StreamInfo | null) {
      if (!stream) {
        sql.exec(`DELETE FROM settings WHERE key = 'selectedStream'`);
        return;
      }
      sql.exec(`INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, "selectedStream", JSON.stringify(stream));
    },

    loadSelectedStream(): StreamInfo | null {
      const row = tryOne(sql.exec(`SELECT value FROM settings WHERE key = ?`, "selectedStream") as unknown as { one(): { value: string } });
      if (!row) return null;
      try {
        return JSON.parse(row.value) as StreamInfo;
      } catch {
        return null;
      }
    },

    // ── oauth state (durable — Map in memory dies when DO hibernates/restarts) ──
    saveOAuthState(state: string, expiresAt: number) {
      sql.exec(`INSERT INTO oauth_states(state, expires_at) VALUES(?, ?) ON CONFLICT(state) DO UPDATE SET expires_at = excluded.expires_at`, state, expiresAt);
      // opportunistic prune
      sql.exec(`DELETE FROM oauth_states WHERE expires_at < ?`, Date.now());
    },

    loadOAuthState(state: string): number | null {
      const row = tryOne(sql.exec(`SELECT expires_at FROM oauth_states WHERE state = ?`, state) as unknown as { one(): { expires_at: number } });
      return row ? Number(row.expires_at) : null;
    },

    deleteOAuthState(state: string) {
      sql.exec(`DELETE FROM oauth_states WHERE state = ?`, state);
    },

    pruneOldData() {
      const cutoff = Date.now() - 1000 * 60 * 60 * 24 * 30;
      sql.exec(`DELETE FROM events WHERE status = 'done' AND created_at < ?`, cutoff);
      sql.exec(`DELETE FROM processed_eliminations WHERE created_at < ?`, cutoff);
      sql.exec(`DELETE FROM oauth_states WHERE expires_at < ?`, Date.now());
    },
  };
}

type GameEventRow = {
  id: string;
  type: GameEvent["type"];
  actor_name: string | null;
  actor_image: string | null;
  count: number;
  source: GameEvent["source"];
  simulated: number;
  message: string | null;
  created_at: number;
  extra_json?: string | null;
  coin_value?: number | null;
  gift_name?: string | null;
};

function rowToEvent(row: GameEventRow): GameEvent {
  let extra: Record<string, unknown> | null = null;
  let coinValue: number | null = (row as { coin_value?: number | null }).coin_value ?? null;
  let giftName: string | null = (row as { gift_name?: string | null }).gift_name ?? null;
  let giftImageUrl: string | null = null;
  let comboCount: number | null = null;
  if (row.extra_json) {
    try {
      const parsed = JSON.parse(row.extra_json);
      if (parsed && typeof parsed === "object") {
        extra = parsed as Record<string, unknown>;
        if (coinValue == null && typeof parsed.coinValue === "number") coinValue = parsed.coinValue;
        if (giftName == null && typeof parsed.giftName === "string") giftName = parsed.giftName;
        if (typeof parsed.giftImageUrl === "string") giftImageUrl = parsed.giftImageUrl;
        if (typeof parsed.comboCount === "number") comboCount = parsed.comboCount;
      }
    } catch {}
  }
  return {
    id: row.id,
    type: row.type,
    actorName: row.actor_name,
    actorImage: row.actor_image,
    count: row.count,
    source: row.source,
    simulated: Boolean(row.simulated),
    message: row.message,
    createdAt: row.created_at,
    coinValue,
    giftName,
    giftImageUrl,
    comboCount,
    extra,
  };
}

export type Db = ReturnType<typeof createDb>;
export type SqlStorage = DurableObjectStorage["sql"];
