import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { DEFAULT_SETTINGS } from "./types.js";
import type { AppSettings, GameEvent, Stats, StreamInfo } from "./types.js";
import { logger } from "./logger.js";

fs.mkdirSync(path.dirname(config.databasePath), { recursive: true });

export const db = new DatabaseSync(config.databasePath);
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA synchronous = NORMAL");
db.exec("PRAGMA foreign_keys = ON");

db.exec(`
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
`);

// Lightweight migration for databases created by earlier builds.
try {
  db.exec("ALTER TABLE stream_state ADD COLUMN generation INTEGER NOT NULL DEFAULT 0");
} catch {
  // Column already exists.
}

db.exec(`
  CREATE TABLE IF NOT EXISTS stats (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS processed_eliminations (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
`);

const settingGet = db.prepare("SELECT value FROM settings WHERE key = ?");
const settingSet = db.prepare(
  "INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
);

export function getSettings(): AppSettings {
  const result = { ...DEFAULT_SETTINGS, mode: config.appMode };
  for (const key of Object.keys(result) as (keyof AppSettings)[]) {
    const row = settingGet.get(key) as { value: string } | undefined;
    if (!row) continue;
    try {
      (result as Record<string, unknown>)[key] = JSON.parse(row.value);
    } catch {
      logger.warn({ key }, "Ignoring malformed setting");
    }
  }
  return result;
}

export function updateSettings(patch: Partial<AppSettings>): AppSettings {
  const current = getSettings();
  const next = { ...current, ...patch };
  for (const [key, value] of Object.entries(patch)) {
    settingSet.run(key, JSON.stringify(value));
  }
  return next;
}

interface EventRow {
  id: string;
  type: GameEvent["type"];
  actor_name: string | null;
  actor_image: string | null;
  count: number;
  source: GameEvent["source"];
  simulated: number;
  message: string | null;
  created_at: number;
}

function rowToEvent(row: EventRow): GameEvent {
  return {
    id: row.id,
    type: row.type,
    actorName: row.actor_name,
    actorImage: row.actor_image,
    count: row.count,
    source: row.source,
    simulated: Boolean(row.simulated),
    message: row.message,
    createdAt: row.created_at
  };
}

export function insertEvent(event: GameEvent): boolean {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO events
       (id, type, actor_name, actor_image, count, source, simulated, message, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
    )
    .run(
      event.id,
      event.type,
      event.actorName,
      event.actorImage,
      event.count,
      event.source,
      event.simulated ? 1 : 0,
      event.message,
      event.createdAt
    );
  return result.changes > 0;
}

export function getEvent(id: string): (GameEvent & { status: string }) | null {
  const row = db.prepare("SELECT * FROM events WHERE id = ?").get(id) as
    | (EventRow & { status: string })
    | undefined;
  return row ? { ...rowToEvent(row), status: row.status } : null;
}

export function getPendingEvents(limit = 100): GameEvent[] {
  const rows = db
    .prepare("SELECT * FROM events WHERE status IN ('pending', 'active') ORDER BY created_at, rowid LIMIT ?")
    .all(limit) as unknown as EventRow[];
  return rows.map(rowToEvent);
}

export function getRecentEvents(limit = 100): (GameEvent & { status: string })[] {
  const rows = db
    .prepare("SELECT * FROM events ORDER BY created_at DESC, rowid DESC LIMIT ?")
    .all(limit) as unknown as (EventRow & { status: string })[];
  return rows.map((row) => ({ ...rowToEvent(row), status: row.status }));
}

export function getNextPendingEvent(): GameEvent | null {
  const row = db
    .prepare(
      "SELECT * FROM events WHERE status = 'pending' ORDER BY created_at ASC, rowid ASC LIMIT 1"
    )
    .get() as EventRow | undefined;
  return row ? rowToEvent(row) : null;
}

export function getQueueDepth(): number {
  const row = db
    .prepare("SELECT COUNT(*) AS count FROM events WHERE status IN ('pending', 'active')")
    .get() as { count: number };
  return Number(row.count);
}

export function setEventStatus(id: string, status: "pending" | "active" | "done" | "failed"): void {
  db.prepare("UPDATE events SET status = ?, completed_at = ? WHERE id = ?").run(
    status,
    status === "done" ? Date.now() : null,
    id
  );
}

export function resetActiveEvents(): void {
  db.prepare("UPDATE events SET status = 'pending' WHERE status = 'active'").run();
}

export function addActivity(level: "info" | "warn" | "error", message: string): void {
  db.prepare("INSERT INTO activity(level, message, created_at) VALUES(?, ?, ?)").run(
    level,
    message.slice(0, 1000),
    Date.now()
  );
  db.prepare(
    "DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity ORDER BY id DESC LIMIT 500)"
  ).run();
}

export interface ActivityEntry {
  id: number;
  level: string;
  message: string;
  createdAt: number;
}

export function getActivity(limit = 100): ActivityEntry[] {
  const rows = db
    .prepare("SELECT id, level, message, created_at FROM activity ORDER BY id DESC LIMIT ?")
    .all(limit) as { id: number; level: string; message: string; created_at: number }[];
  return rows.map((row) => ({
    id: row.id,
    level: row.level,
    message: row.message,
    createdAt: row.created_at
  }));
}

function statNumber(key: string, fallback = 0): number {
  const row = db.prepare("SELECT value FROM stats WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row ? Number(row.value) : fallback;
}

function statString(key: string): string | null {
  const row = db.prepare("SELECT value FROM stats WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

function setStat(key: string, value: string | number | null): void {
  if (value === null) {
    db.prepare("DELETE FROM stats WHERE key = ?").run(key);
    return;
  }
  db.prepare(
    "INSERT INTO stats(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, String(value));
}

export function getStats(): Stats {
  const subscriber = statString("subscriberCount");
  const likes = statString("likeCount");
  return {
    crowsEliminated: statNumber("crowsEliminated"),
    subscriberCount: subscriber === null ? null : Number(subscriber),
    likeCount: likes === null ? null : Number(likes),
    eventsProcessed: statNumber("eventsProcessed"),
    lastSubscriberName: statString("lastSubscriberName")
  };
}

export function setSubscriberCount(count: number | null): void {
  setStat("subscriberCount", count);
}

export function setLikeCount(count: number | null): void {
  setStat("likeCount", count);
}

export function incrementCrows(count = 1): void {
  setStat("crowsEliminated", statNumber("crowsEliminated") + count);
}

export function incrementEventsProcessed(): void {
  setStat("eventsProcessed", statNumber("eventsProcessed") + 1);
}

export function setLastSubscriberName(name: string | null): void {
  setStat("lastSubscriberName", name);
}

export function resetStats(): void {
  db.prepare(
    "DELETE FROM stats WHERE key IN ('crowsEliminated', 'eventsProcessed', 'lastSubscriberName')"
  ).run();
  db.prepare("DELETE FROM processed_eliminations").run();
}

export function getEliminationCount(eventId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS count FROM processed_eliminations WHERE event_id = ?")
    .get(eventId) as { count: number };
  return Number(row.count);
}

export function recordElimination(id: string, eventId: string): boolean {
  const insert = db
    .prepare("INSERT OR IGNORE INTO processed_eliminations(id, event_id, created_at) VALUES(?, ?, ?)")
    .run(id, eventId, Date.now());
  if (insert.changes > 0) {
    incrementCrows(1);
    return true;
  }
  return false;
}

export interface StoredStreamState {
  broadcastId: string;
  videoId: string;
  liveChatId: string;
  likeCount: number | null;
  subscriberCount: number | null;
  pageToken: string | null;
  generation?: number;
}

export function getStreamState(broadcastId: string): StoredStreamState | null {
  const row = db.prepare("SELECT * FROM stream_state WHERE broadcast_id = ?").get(broadcastId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  return {
    broadcastId: String(row.broadcast_id),
    videoId: String(row.video_id),
    liveChatId: String(row.live_chat_id),
    likeCount: row.like_count === null ? null : Number(row.like_count),
    subscriberCount: row.subscriber_count === null ? null : Number(row.subscriber_count),
    pageToken: row.page_token === null ? null : String(row.page_token),
    generation: row.generation === undefined ? 0 : Number(row.generation)
  };
}

export function saveStreamState(state: StoredStreamState): void {
  db.prepare(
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
      updated_at = excluded.updated_at`
  ).run(
    state.broadcastId,
    state.videoId,
    state.liveChatId,
    state.likeCount,
    state.subscriberCount,
    state.pageToken,
    state.generation ?? 0,
    Date.now()
  );
}

export function saveOAuth(tokens: string, channel: unknown): void {
  db.prepare(
    `INSERT INTO oauth_tokens(id, tokens, channel_json, updated_at) VALUES(1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET tokens = excluded.tokens,
       channel_json = excluded.channel_json, updated_at = excluded.updated_at`
  ).run(tokens, channel ? JSON.stringify(channel) : null, Date.now());
}

export function loadOAuth(): { tokens: string; channel: ConnectionChannel | null } | null {
  const row = db.prepare("SELECT tokens, channel_json FROM oauth_tokens WHERE id = 1").get() as
    | { tokens: string; channel_json: string | null }
    | undefined;
  if (!row) return null;
  return {
    tokens: row.tokens,
    channel: row.channel_json ? JSON.parse(row.channel_json) : null
  };
}

export interface ConnectionChannel {
  id: string;
  title: string;
  thumbnailUrl: string | null;
}

export function clearOAuth(): void {
  db.prepare("DELETE FROM oauth_tokens").run();
}

export function saveSelectedStream(stream: StreamInfo | null): void {
  if (!stream) {
    db.prepare("DELETE FROM settings WHERE key = 'selectedStream'").run();
    return;
  }
  settingSet.run("selectedStream", JSON.stringify(stream));
}

export function loadSelectedStream(): StreamInfo | null {
  const row = settingGet.get("selectedStream") as { value: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value) as StreamInfo;
  } catch {
    return null;
  }
}

export function pruneOldData(): void {
  const cutoff = Date.now() - 1000 * 60 * 60 * 24 * 30;
  db.prepare("DELETE FROM events WHERE status = 'done' AND created_at < ?").run(cutoff);
  db.prepare("DELETE FROM processed_eliminations WHERE created_at < ?").run(cutoff);
}
