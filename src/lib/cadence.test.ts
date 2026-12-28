import { test } from "node:test";
import assert from "node:assert/strict";
import { daysUntilDue, isDue, nextDueAt } from "./cadence.ts";

const now = new Date("2026-03-10T12:00:00Z");
const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000);

test("no cadence is never due", () => {
  const item = { cadenceDays: null, lastOrderedAt: daysAgo(400) };
  assert.equal(nextDueAt(item), null);
  assert.equal(isDue(item, now), false);
  assert.equal(daysUntilDue(item, now), null);
});

test("never ordered is due at once", () => {
  assert.equal(isDue({ cadenceDays: 30, lastOrderedAt: null }, now), true);
});

test("due exactly on the day, not before", () => {
  assert.equal(isDue({ cadenceDays: 7, lastOrderedAt: daysAgo(6) }, now), false);
  assert.equal(isDue({ cadenceDays: 7, lastOrderedAt: daysAgo(7) }, now), true);
  assert.equal(daysUntilDue({ cadenceDays: 7, lastOrderedAt: daysAgo(4) }, now), 3);
  assert.equal(daysUntilDue({ cadenceDays: 7, lastOrderedAt: daysAgo(10) }, now), -3);
});
