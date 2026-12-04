import type { GameEvent } from "./types.js";
import {
  addActivity,
  getActivity,
  getEliminationCount,
  getNextPendingEvent,
  getQueueDepth,
  getRecentEvents,
  getSettings,
  getStats,
  incrementEventsProcessed,
  insertEvent,
  resetActiveEvents,
  setEventStatus,
  setLastSubscriberName
} from "./db.js";
import { logger } from "./logger.js";

interface Transport {
  broadcast(message: unknown): void;
  clientCount(): number;
}

class EventService {
  private transport: Transport | null = null;
  private activeId: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private attempts = new Map<string, number>();

  setTransport(transport: Transport): void {
    this.transport = transport;
    resetActiveEvents();
  }

  enqueue(event: GameEvent): boolean {
    const inserted = insertEvent(event);
    if (!inserted) {
      logger.debug({ eventId: event.id }, "Duplicate event ignored");
      return false;
    }
    const label = event.actorName ? `${event.actorName}` : event.type;
    addActivity(
      "info",
      `${event.simulated ? "[TEST] " : ""}${label}: ${event.type} ×${event.count} (${event.source})`
    );
    if (event.type === "subscriber" && !event.simulated) {
      setLastSubscriberName(
        event.actorName ?? "Subscriber count increased (identity unavailable)"
      );
    }
    logger.info({ eventId: event.id, type: event.type, count: event.count }, "Event queued");
    this.broadcastActivity();
    this.pump();
    return true;
  }

  private broadcastActivity(): void {
    this.transport?.broadcast({
      type: "activity",
      activity: getActivity(100),
      recentEvents: getRecentEvents(100)
    });
  }

  private killsFor(event: GameEvent): number {
    if (event.type === "like") return Math.max(1, event.count);
    if (event.type === "subscriber" || event.type === "member") {
      return Math.max(1, event.count) * 3;
    }
    return 0;
  }

  pump(): void {
    if (!this.transport || this.transport.clientCount() === 0 || this.activeId) return;
    const next = getNextPendingEvent();
    if (!next) return;
    this.activeId = next.id;
    setEventStatus(next.id, "active");
    this.transport.broadcast({
      type: "game:event",
      event: next,
      completedKills: getEliminationCount(next.id)
    });
    const kills = this.killsFor(next);
    const speed = getSettings().animationSpeed;
    const timeout = Math.min(3_600_000, Math.max(20_000, (kills * 1800) / speed + 10_000));
    this.timer = setTimeout(() => this.handleTimeout(next.id), timeout);
    logger.info({ eventId: next.id, timeout }, "Event dispatched to renderer");
  }

  complete(eventId: string): boolean {
    if (eventId !== this.activeId) return false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.activeId = null;
    this.attempts.delete(eventId);
    setEventStatus(eventId, "done");
    incrementEventsProcessed();
    addActivity("info", `Event completed: ${eventId}`);
    this.broadcastActivity();
    this.transport?.broadcast({ type: "stats", stats: getStats() });
    setTimeout(() => this.pump(), 450);
    return true;
  }

  private handleTimeout(eventId: string): void {
    if (eventId !== this.activeId) return;
    const attempt = (this.attempts.get(eventId) ?? 0) + 1;
    this.attempts.set(eventId, attempt);
    this.activeId = null;
    this.timer = null;
    if (attempt < 3 && this.transport && this.transport.clientCount() > 0) {
      logger.warn({ eventId, attempt }, "Renderer did not acknowledge event; retrying");
      addActivity("warn", `Renderer timed out; retrying event ${eventId} (attempt ${attempt})`);
      setEventStatus(eventId, "pending");
      this.pump();
    } else {
      logger.error({ eventId, attempt }, "Event failed after renderer retries");
      addActivity("error", `Event was not acknowledged by a renderer: ${eventId}`);
      setEventStatus(eventId, "failed");
      this.attempts.delete(eventId);
      this.pump();
    }
    this.broadcastActivity();
  }

  handleClientCount(count: number): void {
    if (count === 0 && this.activeId) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      setEventStatus(this.activeId, "pending");
      logger.info({ eventId: this.activeId }, "Renderer disconnected; event returned to queue");
      this.activeId = null;
    }
    if (count > 0) this.pump();
  }

  get queueDepth(): number {
  return getQueueDepth();
}
}

export const eventService = new EventService();
