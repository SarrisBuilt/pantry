// The real store finder when the AI fails halfway: in-memory tables, a fake
// browser engine and a fake fetch. No database, browser or network.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { FAKE_BOT, stubModules } from "./test-stubs.mjs";

stubModules({
  // Unlike FAKE_TENANT, this one records which household was asked for.
  "@/lib/tenant": "export const withHouseholdScope = (id, fn) => { globalThis.scopes.push(id); return fn(globalThis.fakeTx); }",
  "@/lib/instacart-bot.mjs": FAKE_BOT,
  "@prisma/client": 'export const Prisma = { DbNull: "DbNull" }',
});
const { findMatchesForItem, summaryLine } = await import("./find-matches.ts");

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;
const g = globalThis as Record<string, any>;
const HOUSEHOLD = 42;
const link = (slug: string, id = 111) => `https://www.instacart.com/products/${id}?retailerSlug=${slug}`;
const stores: Row[] = ["Aldi", "Costco", "Kroger", "Publix", "Target", "Sprouts", "Wegmans"].map((label, i) => ({
  id: i + 1, label, slug: label.toLowerCase(), enabled: true,
}));
const [ALDI, COSTCO, KROGER, PUBLIX, TARGET, SPROUTS, WEGMANS] = stores.map((s) => s.id);
const PUBLIX_BY_HAND = { itemId: 1, storeId: PUBLIX, externalRef: link("publix", 999), priceCents: 777, matchKind: null, matchName: "Hand picked" };
const EXACT = { matchedVia: "PINNED", priceCents: 300, inStock: true, matchKind: "EXACT", matchName: "Whole Milk, 1 gal" };

let item: Row, mappings: Row[], locked: number[], missing: number[], aiCalls: number, aiModels: string[], aiPrefs: unknown;
const saved = { ...process.env };
const realFetch = globalThis.fetch;
const at = (storeId: number) => mappings.find((m) => m.storeId === storeId);

beforeEach(() => {
  for (const name of Object.keys(process.env)) if (/^AI_|_API_KEY$|_MODEL$/.test(name)) delete process.env[name];
  process.env.OPENAI_API_KEY = "test-key";
  g.scopes = [];
  locked = [];
  missing = [TARGET, SPROUTS];
  aiCalls = 0;
  aiModels = [];
  aiPrefs = null;
  item = { id: 1, name: "New item", category: null, favoriteStoreId: null, matchSuggestions: null };
  mappings = [
    { id: 1, itemId: 1, storeId: ALDI, externalRef: link("aldi"), matchKind: null, priceCents: null },
    // Linked by hand before the run.
    { id: 2, itemId: 1, storeId: COSTCO, externalRef: link("costco", 555), matchKind: null, priceCents: 888, matchName: "Also by hand" },
    // An old placeholder without a link: this one may be filled in.
    { id: 3, itemId: 1, storeId: WEGMANS, externalRef: "", matchKind: null, priceCents: null },
  ];
  g.fakeTx = {
    household: { findUniqueOrThrow: async () => ({ aiPrefs }) },
    $queryRaw: async (_sql: unknown, id: number) => { locked.push(id); return []; },
    store: {
      findMany: async () => stores,
      findUnique: async ({ where }: any) => stores.find((s) => s.id === where.id),
    },
    item: {
      findUniqueOrThrow: async () => ({ ...item, mappings: mappings.map((m) => ({ ...m, store: stores[m.storeId - 1] })) }),
      update: async ({ data }: any) => Object.assign(item, data),
    },
    itemMapping: {
      findUnique: async ({ where }: any) => mappings.find((m) => m.id === where.id),
      update: async ({ where, data }: any) => Object.assign(mappings.find((m) => m.id === where.id)!, data),
      createMany: async ({ data: [row], skipDuplicates }: any) => {
        assert.equal(skipDuplicates, true);
        assert.ok(locked.includes(row.storeId), "the store is locked before a link is saved");
        if (at(row.storeId)) return { count: 0 };
        mappings.push(row);
        return { count: 1 };
      },
      updateMany: async ({ where, data }: any) => {
        const hits = mappings.filter((m) => m.itemId === where.itemId && m.storeId === where.storeId && m.externalRef === where.externalRef);
        for (const m of hits) Object.assign(m, data);
        return { count: hits.length };
      },
    },
  };
  // Every store carries the product but the `missing` ones. As in the real
  // engine, the product is described only when a store lacks it.
  // Publix gets linked by hand while the browser is busy.
  g.fakeBot = {
    findAcrossStores: async (source: Row, targets: Row[], opts: Row) => {
      assert.deepEqual(targets.map((t) => t.storeId), [KROGER, PUBLIX, TARGET, SPROUTS, WEGMANS]);
      mappings.push({ ...PUBLIX_BY_HAND });
      const title = "Whole Milk, 1 gal";
      let aiError: string | undefined;
      if (!opts.exactOnly && missing.length) await source.describe(title).catch((err: Error) => { aiError = err.message; });
      const results = targets.map(({ storeId, slug }) => {
        if (!missing.includes(storeId)) return { storeId, exact: { url: link(slug), priceCents: 300, inStock: true } };
        if (opts.exactOnly || aiError) return { storeId, noExact: true };
        const card = { url: link(slug, 222), text: "Milk 1 gal", priceCents: 250, inStock: true, sponsored: false };
        return { storeId, candidates: storeId === TARGET ? [card] : [] };
      });
      return { source: { title, priceCents: 349, inStock: true }, results, ...(aiError && { aiError }) };
    },
  };
});
afterEach(() => { process.env = { ...saved }; globalThis.fetch = realFetch; });

/** The AI answers with these, then fails. */
const aiAnswers = (...answers: unknown[]) => {
  globalThis.fetch = (async (_url, init) => {
    aiCalls++;
    aiModels.push(JSON.parse(String(init!.body)).model);
    return answers.length
      ? Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(answers.shift()) } }] })
      : Response.json({ error: { message: "model overloaded" } }, { status: 500 });
  }) as typeof fetch;
};
const AI_ERROR = "OpenAI API returned an error (HTTP 500): model overloaded";
const DESCRIPTION = { query: "whole milk", shortName: "Whole milk", category: "Dairy" };

/** What must hold after a run, whichever AI call failed. */
function assertExactMatchesSaved() {
  assert.equal(at(ALDI)!.priceCents, 349, "the source is priced");
  assert.equal(at(ALDI)!.externalRef, link("aldi"));
  for (const id of [KROGER, WEGMANS]) {
    const { matchedVia, priceCents, inStock, matchKind, matchName, externalRef } = at(id)!;
    assert.deepEqual({ matchedVia, priceCents, inStock, matchKind, matchName }, EXACT);
    assert.equal(externalRef, link(stores[id - 1].slug));
  }
  assert.deepEqual(at(PUBLIX), PUBLIX_BY_HAND, "a link made during the run is untouched");
  const { externalRef, priceCents, matchName } = at(COSTCO)!;
  assert.deepEqual([externalRef, priceCents, matchName], [link("costco", 555), 888, "Also by hand"], "an earlier link is untouched");
  assert.equal(at(TARGET), undefined);
  assert.equal(at(SPROUTS), undefined);
  assert.equal(mappings.length, 5);
  assert.deepEqual(locked, [KROGER, PUBLIX, WEGMANS]);
  assert.deepEqual(g.scopes, [HOUSEHOLD, HOUSEHOLD], "both transactions run for the caller's household");
}

test("when describing fails, exact matches, the source price and the page's name are saved", async () => {
  aiAnswers();
  const sum = await findMatchesForItem(HOUSEHOLD, 1, { autoName: true });
  assertExactMatchesSaved();
  assert.deepEqual([item.name, item.category], ["Whole Milk, 1 gal", null]);
  assert.deepEqual([sum.exact, sum.needsAi, sum.none, sum.failed], [["Kroger", "Wegmans"], ["Target", "Sprouts"], [], []]);
  assert.equal(sum.aiError, AI_ERROR);
  assert.equal(
    summaryLine(sum),
    `Aldi price $3.49; same product at Kroger, Wegmans; the exact product is not at Target, Sprouts. AI close matching failed: ${AI_ERROR}.`,
  );
});

test("when picking fails, only the stores with candidates are left open", async () => {
  aiAnswers(DESCRIPTION);
  const earlier = { url: link("target", 333), name: "Milk", priceCents: 1, reason: "different size" };
  item.matchSuggestions = { [TARGET]: earlier };
  const sum = await findMatchesForItem(HOUSEHOLD, 1, { autoName: true });
  assertExactMatchesSaved();
  assert.deepEqual([item.name, item.category], ["Whole milk", "Dairy"]);
  assert.deepEqual(item.matchSuggestions, { [TARGET]: earlier }, "an earlier suggestion stays");
  // The search at Sprouts found nothing, which needs no AI to say.
  assert.deepEqual([sum.exact, sum.needsAi, sum.none, sum.failed], [["Kroger", "Wegmans"], ["Target"], ["Sprouts"], []]);
  assert.equal(
    summaryLine(sum),
    `Aldi price $3.49; same product at Kroger, Wegmans; nothing like it at Sprouts; the exact product is not at Target. AI close matching failed: ${AI_ERROR}.`,
  );
});

test("a name or aisle the household already set is kept when the AI fails", async () => {
  aiAnswers(DESCRIPTION);
  Object.assign(item, { name: "Kids' milk", category: "Snacks" });
  await findMatchesForItem(HOUSEHOLD, 1, { autoName: true });
  assert.deepEqual([item.name, item.category], ["Kids' milk", "Snacks"]);
});

/** Every target but Publix, which was linked by hand during the run. */
const ALL_EXACT = ["Kroger", "Target", "Sprouts", "Wegmans"];
function assertAllExactSaved(sum: Row) {
  assert.deepEqual([sum.exact, sum.needsAi, sum.none, sum.failed], [ALL_EXACT, [], [], []]);
  for (const id of [KROGER, TARGET, SPROUTS, WEGMANS]) assert.deepEqual([at(id)!.matchKind, at(id)!.priceCents], ["EXACT", 300]);
  assert.deepEqual(at(PUBLIX), PUBLIX_BY_HAND);
  assert.equal(at(COSTCO)!.externalRef, link("costco", 555));
  assert.equal(at(ALDI)!.priceCents, 349);
  assert.deepEqual(g.scopes, [HOUSEHOLD, HOUSEHOLD]);
}

test("a pasted link is named by the AI even when every store has the exact product", async () => {
  missing = [];
  aiAnswers(DESCRIPTION);
  const sum = await findMatchesForItem(HOUSEHOLD, 1, { autoName: true });
  assertAllExactSaved(sum);
  assert.equal(aiCalls, 1);
  assert.deepEqual([item.name, item.category], ["Whole milk", "Dairy"]);
  assert.equal(summaryLine(sum), `Aldi price $3.49; same product at ${ALL_EXACT.join(", ")}.`);
});

test("when only the naming fails, everything else is saved and the summary says so", async () => {
  missing = [];
  aiAnswers();
  const sum = await findMatchesForItem(HOUSEHOLD, 1, { autoName: true });
  assertAllExactSaved(sum);
  assert.equal(aiCalls, 1);
  assert.deepEqual([item.name, item.category], ["Whole Milk, 1 gal", null]);
  assert.equal(summaryLine(sum), `Aldi price $3.49; same product at ${ALL_EXACT.join(", ")}. AI auto-naming failed: ${AI_ERROR}.`);
});

test("naming asks the AI only when there is something to fill in", async () => {
  missing = [];
  aiAnswers(DESCRIPTION);
  await findMatchesForItem(HOUSEHOLD, 1);
  assert.equal(aiCalls, 0, "not asked to name the item");
  Object.assign(item, { name: "Kids' milk", category: "Snacks" });
  mappings = mappings.filter((m) => m.storeId === ALDI || m.storeId === COSTCO);
  await findMatchesForItem(HOUSEHOLD, 1, { autoName: true });
  assert.equal(aiCalls, 0, "name and aisle are both set");
  // Only the aisle is missing: the household's own name stays.
  item.category = null;
  mappings = mappings.filter((m) => m.storeId === ALDI || m.storeId === COSTCO);
  await findMatchesForItem(HOUSEHOLD, 1, { autoName: true });
  assert.equal(aiCalls, 1);
  assert.deepEqual([item.name, item.category], ["Kids' milk", "Dairy"]);
});

test("a run uses the matcher model the household picked, from start to end", async () => {
  aiPrefs = { models: { "api:openai": { recipe: "gpt-6.2-sol", matcher: "gpt-6.1-terra" } } };
  aiAnswers(DESCRIPTION, { picks: [] });
  // Picked again while the browser is busy: that counts for the next run.
  const { findAcrossStores } = g.fakeBot;
  g.fakeBot.findAcrossStores = async (...args: unknown[]) => {
    const found = await findAcrossStores(...args);
    aiPrefs = { models: { "api:openai": { matcher: "gpt-6.2-sol" } } };
    return found;
  };
  await findMatchesForItem(HOUSEHOLD, 1);
  assert.deepEqual(aiModels, ["gpt-6.1-terra", "gpt-6.1-terra"]);
});

test("a household whose saved mode is gone gets no AI, not the other one", async () => {
  globalThis.fetch = async () => assert.fail("no request in a mode nobody picked");
  aiPrefs = { mode: "subscription" };
  const sum = await findMatchesForItem(HOUSEHOLD, 1, { autoName: true });
  assertExactMatchesSaved();
  assert.match(summaryLine(sum), /not at Target, Sprouts\. This household's saved AI mode \(Subscription\) is no longer configured in \.env\. Choose an available AI provider/);

  // The other way round. The program is not there: asking it would say so.
  Object.assign(process.env, { AI_PROVIDER: "claude", CLAUDE_BIN: "/nowhere/claude" });
  aiPrefs = { mode: "api" };
  mappings = mappings.filter((m) => m.storeId === ALDI || m.storeId === COSTCO);
  const other = await findMatchesForItem(HOUSEHOLD, 1, { autoName: true });
  assert.equal(other.aiError ?? null, null);
  assert.match(summaryLine(other), /saved AI mode \(API\) is no longer configured/);
});

test("a product nothing is known about is not described", async () => {
  missing = [];
  aiAnswers(DESCRIPTION);
  const { findAcrossStores } = g.fakeBot;
  g.fakeBot.findAcrossStores = async (...args: unknown[]) => ({ ...(await findAcrossStores(...args)), source: { title: "", error: "no price" } });
  const sum = await findMatchesForItem(HOUSEHOLD, 1, { autoName: true });
  assert.equal(aiCalls, 0);
  assert.deepEqual([item.name, item.category], ["New item", null]);
  assert.deepEqual(sum.exact, ALL_EXACT);
});

test("without an AI provider the same matches are saved, and the hint says how to turn it on", async () => {
  delete process.env.OPENAI_API_KEY;
  globalThis.fetch = async () => assert.fail("no request without a provider");
  const sum = await findMatchesForItem(HOUSEHOLD, 1, { autoName: true });
  assertExactMatchesSaved();
  assert.equal(sum.aiError ?? null, null);
  assert.match(summaryLine(sum), /not at Target, Sprouts\. Configure an AI provider in \.env/);
});
