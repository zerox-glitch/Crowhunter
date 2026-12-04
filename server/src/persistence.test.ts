import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { GameEvent } from "./types.js";

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const testDatabase = path.resolve(testDirectory, "../data/persistence-test.sqlite");
process.env.DATABASE_PATH = testDatabase;
for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${testDatabase}${suffix}`, { force: true });

const store = await import("./db.js");

function event(id: string, createdAt: number): GameEvent {
  return {
    id,
    type: "subscriber",
    actorName: "[TEST] Unit Test",
    actorImage: null,
    count: 1,
    source: "test",
    simulated: true,
    message: "Unit test",
    createdAt
  };
}

test("event IDs are deduplicated persistently", () => {
  store.db.exec("DELETE FROM events");
  assert.equal(store.insertEvent(event("event-1", 1)), true);
  assert.equal(store.insertEvent(event("event-1", 1)), false);
  assert.equal(store.getRecentEvents(10).length, 1);
});

test("pending events are returned in arrival order", () => {
  store.db.exec("DELETE FROM events");
  store.insertEvent(event("later", 20));
  store.insertEvent(event("earlier", 10));
  assert.equal(store.getNextPendingEvent()?.id, "earlier");
  store.setEventStatus("earlier", "done");
  assert.equal(store.getNextPendingEvent()?.id, "later");
});

test("elimination IDs cannot increment the counter twice", () => {
  store.db.exec("DELETE FROM processed_eliminations");
  store.db.exec("DELETE FROM stats");
  assert.equal(store.recordElimination("event-1:shot:0", "event-1"), true);
  assert.equal(store.recordElimination("event-1:shot:0", "event-1"), false);
  assert.equal(store.getStats().crowsEliminated, 1);
  assert.equal(store.getEliminationCount("event-1"), 1);
});

test("settings persist and are validated by the API schema at the route boundary", () => {
  const next = store.updateSettings({ maxActiveCrows: 12, animationSpeed: 1.25 });
  assert.equal(next.maxActiveCrows, 12);
  assert.equal(store.getSettings().animationSpeed, 1.25);
  store.updateSettings({ maxActiveCrows: 8, animationSpeed: 1 });
});

test.after(() => {
  store.db.close();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(`${testDatabase}${suffix}`, { force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
});
