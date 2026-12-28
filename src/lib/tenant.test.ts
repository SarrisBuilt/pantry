// The guard in front of every tenant query, on a fake client. The SQL it sends
// is checked against a real database by scripts/test-rls.mjs.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { stubModules } from "./test-stubs.mjs";

const g = globalThis as Record<string, unknown>;
let answer: () => Promise<{ role: string; restricted: boolean }[]>;
let checks: number;
let ran: string[];

g.fakePrisma = {
  $queryRawUnsafe: () => (checks++, answer()),
  $transaction: (fn: (tx: unknown) => unknown) => fn({ $executeRawUnsafe: async (sql: string) => ran.push(sql) }),
};
stubModules({ "@/lib/prisma-scoped": "export const prismaScoped = globalThis.fakePrisma" });
const { withHouseholdScope } = await import("./tenant.ts");

beforeEach(() => {
  g.__pantryRoleCheck = undefined;
  checks = 0;
  ran = [];
  answer = async () => [{ role: "app_user", restricted: true }];
});

test("the role is checked once per process, also when queries start together", async () => {
  assert.deepEqual(await Promise.all([1, 1, 1].map((id) => withHouseholdScope(id, async () => "ok"))), ["ok", "ok", "ok"]);
  await withHouseholdScope(2, async () => {});
  assert.equal(checks, 1);
  assert.equal(ran.at(-1), "SET LOCAL app.household_id = '2'");
});

test("an unrestricted role is refused before any tenant query", async () => {
  for (const rows of [[{ role: "postgres", restricted: false }], []]) {
    answer = async () => rows;
    await assert.rejects(withHouseholdScope(1, async () => assert.fail("must not run")), /Refusing to run: APP_DATABASE_URL connects as "(postgres|unknown)"/);
  }
  assert.deepEqual(ran, []);
});

test("a failed check is tried again instead of being remembered", async () => {
  answer = async () => { throw new Error("connection refused"); };
  await assert.rejects(withHouseholdScope(1, async () => {}), /connection refused/);
  answer = async () => [{ role: "app_user", restricted: true }];
  assert.equal(await withHouseholdScope(1, async () => "ok"), "ok");
  assert.equal(checks, 2);
});

test("only a positive whole number is accepted as a household", async () => {
  for (const id of [0, -1, 1.5, NaN, Infinity, "1' OR 1=1" as unknown as number]) {
    await assert.rejects(withHouseholdScope(id, async () => {}), /positive integer/);
  }
  assert.equal(checks, 0);
});
