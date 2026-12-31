// What a household may pick, what wins, and that a pick can only ever lead to a
// model .env sets up. The CLI is a stand-in and the network a fake.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cliStub } from "./test-cli-stubs.mjs";
import { FAKE_TENANT, stubModules } from "./test-stubs.mjs";

stubModules({ "@/lib/tenant": FAKE_TENANT, "@prisma/client": "export const Prisma = {}" });
const { aiForHousehold, changeAiPrefs, readAiPrefs } = await import("./ai-prefs.ts");
const { generateRecipes } = await import("./recipes.ts");

/* eslint-disable @typescript-eslint/no-explicit-any */
const RECIPE = {
  title: "Soup", dishType: "Soup", servings: 4, prepMinutes: 5, cookMinutes: 10, ingredients: [], stepSections: [], adultAppeal: "Warm",
  nutrition: { calories: 1, proteinG: 1, carbsG: 1, fatG: 1, fiberG: 1, sodiumMg: 1 },
};
const saved = { ...process.env };
const realFetch = globalThis.fetch;
const g = globalThis as Record<string, any>;
let dir: string, cli: ReturnType<typeof cliStub>, sent: string[], stored: any[], aiPrefs: unknown;

const setEnv = (env: Record<string, string>) => {
  process.env = { NODE_ENV: "test", PATH: saved.PATH, HOME: dir, DATA_DIR: dir, CLAUDE_BIN: cli.bin, ...env };
};
const API = { OPENAI_API_KEY: "test-key" };
const BOTH = { ...API, AI_SUB_PROVIDER: "claude" };

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "pantry-prefs-"));
  cli = cliStub(dir, "claude", { recipes: [RECIPE] });
  setEnv(BOTH);
  sent = [];
  stored = [];
  aiPrefs = null;
  globalThis.fetch = (async (_url, init) => {
    sent.push(JSON.parse(String(init!.body)).model);
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ recipes: [RECIPE] }) } }] });
  }) as typeof fetch;
  g.fakeTx = {
    household: { findUniqueOrThrow: async () => ({ mealProfile: null, aiPrefs }) },
    item: { findMany: async () => [{ name: "Milk", onHand: 1, category: null }] },
    recipe: { findMany: async () => [], deleteMany: async () => {}, createMany: async ({ data }: any) => void stored.push(...data) },
  };
});
afterEach(() => {
  process.env = { ...saved };
  globalThis.fetch = realFetch;
  rmSync(dir, { recursive: true, force: true });
});

/** The models the stand-in was asked with. */
const cliModels = () => cli.log().filter((l) => l.asked).map((l) => l.args.at(-1));
const active = (json: unknown) => {
  const s = aiForHousehold(json);
  assert.ok(s.state === "ready");
  return [s.key, s.recipeModel, s.matcherModel];
};

test("stored preferences that are missing or malformed count as never picked", () => {
  for (const json of [null, undefined, "x", 5, [], { mode: 5, models: [] }, { mode: "free", models: "x" }, { models: { "api:openai": 5 } }, { models: { "api:openai": { recipe: 5 } } }]) {
    assert.deepEqual(active(json), ["subscription:claude", "sonnet", "sonnet"], JSON.stringify(json));
  }
  // One bad entry does not take the others along.
  const mixed = { mode: "nope", models: { "api:openai": 5, "subscription:claude": { recipe: "opus", matcher: 5 } } };
  assert.deepEqual(active(mixed), ["subscription:claude", "opus", "sonnet"]);
  assert.deepEqual(readAiPrefs({ mode: "api", more: 1 }), { mode: "api" });
});

test("a saved mode and saved models win over .env while they are on offer", () => {
  const prefs = { mode: "api", models: { "api:openai": { recipe: "gpt-6.2-sol", matcher: "gpt-6.1-terra" }, "subscription:claude": { recipe: "opus" } } };
  assert.deepEqual(active(prefs), ["api:openai", "gpt-6.2-sol", "gpt-6.1-terra"]);
  setEnv({ ...BOTH, AI_MODE: "subscription", AI_RECIPE_MODEL: "env-r" });
  assert.deepEqual(active(prefs), ["api:openai", "gpt-6.2-sol", "gpt-6.1-terra"]);
  const { choices } = aiForHousehold(prefs) as any;
  assert.deepEqual(choices.map((c: any) => [c.key, c.recipeModel, c.matcherModel]), [["subscription:claude", "opus", "sonnet"], ["api:openai", "gpt-6.2-sol", "gpt-6.1-terra"]]);

  // Gone from the list, or picked for another provider: .env counts again.
  setEnv({ ...API, AI_RECIPE_MODEL: "env-r", AI_MODEL: "env-both" });
  assert.deepEqual(active({ mode: "api", models: { "api:openai": { recipe: "retired" }, "subscription:claude": { recipe: "opus" } } }), ["api:openai", "env-r", "env-both"]);
  setEnv({ GEMINI_API_KEY: "k" });
  assert.deepEqual(active(prefs), ["api:gemini", "gemini-3.5-flash-lite", "gemini-3.5-flash-lite"]);
  setEnv({});
  assert.deepEqual(aiForHousehold(prefs), { state: "disabled" });
});

/** Each mode, with settings where only the other one is left. */
const GONE = [
  { savedMode: "subscription", name: "Subscription", env: API, left: "api:openai", model: "gpt-6-luna" },
  { savedMode: "api", name: "API", env: { AI_PROVIDER: "claude", ...API }, left: "subscription:claude", model: "sonnet" },
];

test("a saved mode that is gone stops AI, and is never replaced by the other one", async () => {
  for (const { savedMode, name, env, left, model } of GONE) {
    aiPrefs = { mode: savedMode, models: {} };
    setEnv(env);
    const s = aiForHousehold(aiPrefs);
    assert.ok(s.state === "unavailable");
    assert.deepEqual([s.savedMode, s.choices.map((c) => c.key)], [savedMode, [left]]);
    assert.ok(s.error.startsWith(`This household's saved AI mode (${name}) is no longer configured in .env. Choose an available AI mode`));
    for (const opts of [{}, { model }, { model, choice: left }]) assert.deepEqual(await generateRecipes(1, opts), { error: s.error });
    assert.deepEqual([sent, cli.log(), stored], [[], [], []]);

    // Set up again: it works as before. Or the one that is left is picked on purpose.
    setEnv(BOTH);
    assert.equal(active(aiPrefs)[0].split(":")[0], savedMode);
    setEnv(env);
    const out = changeAiPrefs(aiPrefs, { choice: left, recipe: model, matcher: model });
    assert.ok("prefs" in out);
    assert.deepEqual(active(out.prefs), [left, model, model]);
  }
});

test("saving under the only mode there is binds the household to it", async () => {
  const SUB = { AI_PROVIDER: "claude" };
  const cases = [
    { env: SUB, later: API, mode: "subscription", choice: "subscription:claude", model: "opus" },
    { env: API, later: SUB, mode: "api", choice: "api:openai", model: "gpt-6.2-sol" },
  ];
  for (const { env, later, mode, choice, model } of cases) {
    setEnv(env);
    const out = changeAiPrefs(null, { choice, recipe: model, matcher: model });
    assert.deepEqual(out, { prefs: { mode, models: { [choice]: { recipe: model, matcher: model } } } });
    aiPrefs = JSON.parse(JSON.stringify((out as { prefs: unknown }).prefs)); // as the database gives it back
    // .env is swapped for the other mode, which nobody here agreed to.
    setEnv(later);
    const s = aiForHousehold(aiPrefs);
    assert.ok(s.state === "unavailable");
    assert.equal(s.savedMode, mode);
    assert.deepEqual(await generateRecipes(1), { error: s.error });
    // With both set up, it stays with its own as well.
    setEnv({ ...BOTH, AI_MODE: mode === "api" ? "subscription" : "api" });
    assert.deepEqual(active(aiPrefs), [choice, model, model]);
  }
  assert.deepEqual([sent, cli.log(), stored], [[], [], []]);
});

test("only what is on offer can be saved, and other picks are kept", () => {
  const before = { mode: "api", models: { "api:openai": { recipe: "gpt-6.2-sol", matcher: "gpt-6-luna" } } };
  assert.deepEqual(changeAiPrefs(before, { choice: "subscription:claude", recipe: "opus", matcher: "haiku" }), {
    prefs: { mode: "subscription", models: { ...before.models, "subscription:claude": { recipe: "opus", matcher: "haiku" } } },
  });
  const refused = [
    [{ choice: "subscription:codex", recipe: "gpt-6-astra", matcher: "gpt-6-astra" }, /not set up any more/],
    [{ choice: null, recipe: "opus", matcher: "opus" }, /not set up any more/],
    [{ choice: "subscription:claude", recipe: "gpt-6-luna", matcher: "opus" }, /not on the list for Claude CLI/],
    [{ choice: "subscription:claude", recipe: "opus", matcher: "--x" }, /not on the list/],
    [{ choice: "api:openai", recipe: "gpt-6-luna", matcher: null }, /not on the list for OpenAI/],
  ] as const;
  for (const [picked, words] of refused) assert.match((changeAiPrefs(before, picked) as { error: string }).error, words, JSON.stringify(picked));
  setEnv({});
  assert.match((changeAiPrefs(null, { choice: "api:openai", recipe: "gpt-6-luna", matcher: "gpt-6-luna" }) as { error: string }).error, /not set up/);
});

test("recipes: the model asked for, then the saved one, then .env", async () => {
  setEnv({ ...API, AI_RECIPE_MODEL: "env-r" });
  const make = async (opts?: { model?: string; choice?: string }) => {
    assert.ok("recipes" in (await generateRecipes(1, opts)));
    return sent.at(-1);
  };
  assert.equal(await make(), "env-r");
  assert.equal(await make({ model: "" }), "env-r");
  aiPrefs = { models: { "api:openai": { recipe: "gpt-6.1-terra" } } };
  assert.equal(await make(), "gpt-6.1-terra");
  assert.equal(await make({ model: "gpt-6.2-sol", choice: "api:openai" }), "gpt-6.2-sol");
  assert.equal(stored.length, 4);
});

test("recipes: a model that is not on the list is refused before anything is asked", async () => {
  aiPrefs = { mode: "api" };
  for (const [opts, words] of [
    [{ model: "nope" }, /not on the list for OpenAI/],
    [{ model: "sonnet" }, /not on the list for OpenAI/], // the subscription's
    [{ model: "gpt-6-luna", choice: "subscription:claude" }, /provider changed since this page was opened/],
  ] as const) {
    assert.match((await generateRecipes(1, opts) as { error: string }).error, words);
  }
  assert.deepEqual([sent, cli.log(), stored], [[], [], []]);
});

test("recipes: a household on the subscription never reaches the API, not even when it fails", async () => {
  setEnv({ ...BOTH, AI_MODE: "api" });
  aiPrefs = { mode: "subscription", models: { "subscription:claude": { recipe: "opus" } } };
  assert.ok("recipes" in (await generateRecipes(1)));
  assert.ok("recipes" in (await generateRecipes(1, { model: "haiku" })));
  assert.deepEqual([cliModels(), sent], [["opus", "haiku"], []]);

  const realError = console.error;
  console.error = () => {};
  try {
    cli.play({ lines: [{ type: "result", is_error: true, result: "You've hit your weekly limit" }] });
    await assert.rejects(generateRecipes(1), /at its limit/);
    cli.play({ auth: { loggedIn: true, authMethod: "api_key" } });
    await assert.rejects(generateRecipes(1), /not signed in to a subscription/);
  } finally {
    console.error = realError;
  }
  assert.deepEqual(sent, []);
  // And the other way round.
  aiPrefs = { mode: "api" };
  const asked = cliModels().length;
  await generateRecipes(1);
  assert.deepEqual([sent, cliModels().length], [["gpt-6-luna"], asked]);
});
