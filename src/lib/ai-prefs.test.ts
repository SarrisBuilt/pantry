// What a household may pick, what wins, and that a pick can only ever lead to a
// model .env sets up. The CLI is a stand-in and the network a fake.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { BASE_ENV, cliStub, makeTempDir, removeTempDir } from "./test-cli-stubs.mjs";
import { FAKE_TENANT, stubModules } from "./test-stubs.mjs";

stubModules({ "@/lib/tenant": FAKE_TENANT, "@prisma/client": "export const Prisma = {}" });
const { checkSubscriptions } = await import("./ai.ts");
const { addCustomApiModel, aiForHousehold, changeAiPrefs, householdAi, readAiPrefs, removeCustomApiModel, targetFor } = await import("./ai-prefs.ts");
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
  process.env = { NODE_ENV: "test", ...BASE_ENV, HOME: dir, DATA_DIR: dir, CLAUDE_BIN: cli.bin, AGY_BIN: "/nowhere/agy", CODEX_BIN: "/nowhere/codex", ...env };
};
const API = { OPENAI_API_KEY: "test-key" };
const BOTH = { ...API, AI_SUB_PROVIDER: "claude" };

beforeEach(() => {
  dir = makeTempDir("prefs");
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
  removeTempDir(dir);
});

/** Nobody was asked anything. Looking at how a CLI is signed in is not asking. */
const nothingSent = () => assert.deepEqual([sent, cliModels(), stored], [[], [], []]);
/** The models the stand-in was asked with. */
const cliModels = () => cli.log().filter((l) => l.asked).map((l) => l.args.at(-1));
const active = async (json: unknown) => {
  const s = await aiForHousehold(json);
  assert.ok(s.state === "ready");
  return [s.key, s.recipeModel, s.matcherModel];
};
/** Saves a form the way the action does. */
const save = async (json: unknown, picked: Record<string, unknown>) =>
  changeAiPrefs(json, { recipeEffort: null, matcherEffort: null, ...picked } as any, await checkSubscriptions());

test("stored preferences that are missing or malformed count as never picked", async () => {
  for (const json of [null, undefined, "x", 5, [], { mode: 5, models: [] }, { mode: "free", models: "x" }, { models: { "api:openai": 5 } }, { models: { "api:openai": { recipe: 5 } } }]) {
    assert.deepEqual(await active(json), ["subscription:claude", "sonnet", "sonnet"], JSON.stringify(json));
  }
  // One bad entry does not take the others along.
  const mixed = { mode: "nope", models: { "api:openai": 5, "subscription:claude": { recipe: "opus", matcher: 5 } } };
  assert.deepEqual(await active(mixed), ["subscription:claude", "opus", "sonnet"]);
  assert.deepEqual(readAiPrefs({ mode: "api", more: 1 }), { mode: "api" });
});

test("a saved mode and saved models win over .env while they are on offer", async () => {
  const prefs = { mode: "api", models: { "api:openai": { recipe: "gpt-6.2-sol", matcher: "gpt-6.1-terra" }, "subscription:claude": { recipe: "opus" } } };
  assert.deepEqual(await active(prefs), ["api:openai", "gpt-6.2-sol", "gpt-6.1-terra"]);
  setEnv({ ...BOTH, AI_API_PROVIDERS: "openai", AI_MODE: "subscription", AI_RECIPE_MODEL: "env-r" });
  assert.deepEqual(await active(prefs), ["api:openai", "gpt-6.2-sol", "gpt-6.1-terra"]);
  const { choices } = (await aiForHousehold(prefs)) as any;
  assert.deepEqual(choices.map((c: any) => [c.key, c.recipeModel, c.matcherModel]), [["subscription:claude", "opus", "sonnet"], ["api:openai", "gpt-6.2-sol", "gpt-6.1-terra"]]);

  // Gone from the list, or picked for another provider: .env counts again.
  setEnv({ ...API, AI_RECIPE_MODEL: "env-r", AI_MODEL: "env-both" });
  assert.deepEqual(await active({ mode: "api", models: { "api:openai": { recipe: "retired" }, "subscription:claude": { recipe: "opus" } } }), ["api:openai", "env-r", "env-both"]);
  setEnv({ GEMINI_API_KEY: "k" });
  assert.equal((await aiForHousehold(prefs)).state, "unavailable", "its models say it was OpenAI");
  assert.deepEqual(await active({ mode: "api" }), ["api:gemini", "gemini-3.5-flash-lite", "gemini-3.5-flash-lite"]);
  setEnv({});
  assert.deepEqual(await aiForHousehold(prefs), { state: "disabled" });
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
    const s = await aiForHousehold(aiPrefs);
    assert.ok(s.state === "unavailable");
    assert.deepEqual(s.choices.map((c) => c.key), [left]);
    assert.ok(s.error.startsWith(`This household's saved AI mode (${name}) is no longer configured in .env. Choose an available AI provider`));
    for (const opts of [{}, { model }, { model, choice: left }]) assert.deepEqual(await generateRecipes(1, opts), { error: s.error });
    nothingSent();

    // Set up again: it works as before. Or the one that is left is picked on purpose.
    setEnv(BOTH);
    assert.equal((await active(aiPrefs))[0].split(":")[0], savedMode);
    setEnv(env);
    const out = await save(aiPrefs, { choice: left, recipe: model, matcher: model });
    assert.ok("prefs" in out);
    assert.deepEqual(await active(out.prefs), [left, model, model]);
  }
});

test("saving under the only mode there is binds the household to it", async () => {
  const SUB = { AI_PROVIDER: "claude" };
  const cases = [
    { env: SUB, later: API, mode: "subscription", choice: "subscription:claude", model: "opus", effort: "high" },
    { env: API, later: SUB, mode: "api", choice: "api:openai", model: "gpt-6.2-sol", effort: "default" },
  ];
  for (const { env, later, mode, choice, model, effort } of cases) {
    setEnv(env);
    const out = await save(null, { choice, recipe: model, matcher: model });
    assert.deepEqual(out, { prefs: { route: choice, mode, models: { [choice]: { recipe: model, recipeEffort: effort, matcher: model, matcherEffort: effort } } } });
    aiPrefs = JSON.parse(JSON.stringify((out as { prefs: unknown }).prefs)); // as the database gives it back
    // .env is swapped for the other mode, which nobody here agreed to.
    setEnv(later);
    const s = await aiForHousehold(aiPrefs);
    assert.ok(s.state === "unavailable");
    assert.match(s.error, mode === "api" ? /set to OpenAI API, which is no longer configured in \.env/ : /set to Claude CLI, which is no longer configured in \.env/);
    assert.deepEqual(await generateRecipes(1), { error: s.error });
    // With both set up, it stays with its own as well.
    setEnv({ ...BOTH, AI_API_PROVIDERS: "openai", AI_MODE: mode === "api" ? "subscription" : "api" });
    assert.deepEqual(await active(aiPrefs), [choice, model, model]);
  }
  nothingSent();
});

test("a saved API provider that .env leaves out stops AI, though its key is still there", async () => {
  aiPrefs = { route: "api:openai", mode: "api" };
  for (const rule of [{ AI_MODE: "subscription" }, { AI_PROVIDER: "claude" }] as Record<string, string>[]) {
    setEnv({ ...BOTH, ...rule });
    const s = await aiForHousehold(aiPrefs);
    assert.ok(s.state === "unavailable");
    assert.match(s.error, /set to OpenAI API, which is left out by the settings in \.env/);
    for (const opts of [{}, { choice: "api:openai" }, { choice: "subscription:claude" }]) assert.deepEqual(await generateRecipes(1, opts), { error: s.error });
  }
  nothingSent();
});

test("only what is on offer can be saved, and other picks are kept", async () => {
  const before = { mode: "api", models: { "api:openai": { recipe: "gpt-6.2-sol", matcher: "gpt-6-luna" } } };
  assert.deepEqual(await save(before, { choice: "subscription:claude", recipe: "opus", recipeEffort: "max", matcher: "haiku" }), {
    prefs: { route: "subscription:claude", mode: "subscription", models: { ...before.models, "subscription:claude": { recipe: "opus", recipeEffort: "max", matcher: "haiku" } } },
  });
  const refused = [
    [{ choice: "subscription:codex", recipe: "gpt-6-astra", matcher: "gpt-6-astra" }, /not available any more/],
    [{ choice: null, recipe: "opus", matcher: "opus" }, /not available any more/],
    [{ choice: "subscription:claude", recipe: "gpt-6-luna", matcher: "opus" }, /not on the list for Claude CLI/],
    [{ choice: "subscription:claude", recipe: "opus", matcher: "--x" }, /not on the list/],
    [{ choice: "api:openai", recipe: "gpt-6-luna", matcher: null }, /Pick a model from the list for OpenAI/],
    [{ choice: "subscription:claude", recipe: "opus", recipeEffort: "ultra", matcher: "opus" }, /opus does not have that effort level/],
    [{ choice: "subscription:claude", recipe: "opus", matcher: "haiku", matcherEffort: "low" }, /haiku does not have that effort level/],
    [{ choice: "api:openai", recipe: "gpt-6-luna", recipeEffort: "max", matcher: "gpt-6-luna" }, /does not have that effort level/],
  ] as const;
  for (const [picked, words] of refused) assert.match((await save(before, picked) as { error: string }).error, words, JSON.stringify(picked));
  setEnv({});
  assert.match((await save(null, { choice: "api:openai", recipe: "gpt-6-luna", matcher: "gpt-6-luna" }) as { error: string }).error, /not available/);
});

/** What is saved after a change, the way the database gives it back. */
const done = (out: any) => (assert.ok("prefs" in out, out.error), JSON.parse(JSON.stringify(out.prefs)));
const errorOf = (out: any): string => (assert.ok("error" in out, "it was accepted"), out.error);
const listed = (json: unknown, key = "api:openai") => (householdAi(json, []) as any).choices.find((c: any) => c.key === key).models;
const ids = (json: unknown, key?: string) => listed(json, key).map((m: any) => m.id);

test("an added model is on offer, can be saved for each job, and answers, all without a restart", async () => {
  setEnv(API);
  const before = { enabledSubs: { claude: false }, route: "api:openai", mode: "api", models: { "api:openai": { recipe: "gpt-6.2-sol", matcher: "gpt-6-luna" } } };
  aiPrefs = done(addCustomApiModel(before, "api:openai", "maker/model:1", []));
  assert.deepEqual(aiPrefs, { ...before, customModels: { "api:openai": ["maker/model:1"] } });
  assert.deepEqual(await active(aiPrefs), ["api:openai", "gpt-6.2-sol", "gpt-6-luna"], "adding is not picking");
  // For one batch, and then as the saved one.
  assert.ok("recipes" in (await generateRecipes(1, { model: "maker/model:1" })));
  aiPrefs = done(await save(aiPrefs, { choice: "api:openai", recipe: "maker/model:1", matcher: "maker/model:1" }));
  assert.deepEqual((aiPrefs as any).customModels, { "api:openai": ["maker/model:1"] });
  const ai = await aiForHousehold(aiPrefs);
  assert.ok(ai.state === "ready");
  for (const role of ["recipe", "matcher"] as const) {
    assert.deepEqual(targetFor(ai, role), { target: { mode: "api", provider: "openai", model: "maker/model:1", effort: "default", custom: true } });
  }
  assert.ok("recipes" in (await generateRecipes(1)));
  assert.deepEqual(sent, ["maker/model:1", "maker/model:1"]);
  // One that nobody added is still nothing.
  assert.match(errorOf(targetFor(ai, "recipe", { model: "maker/model:2" })), /not on the list for OpenAI/);
  assert.match(errorOf(await save(aiPrefs, { choice: "api:openai", recipe: "maker/model:2", matcher: "gpt-6-luna" })), /not on the list/);
});

test("adding one that is there changes nothing, also on a full list, and the 51st is refused", () => {
  const own = Array.from({ length: 45 }, (_, i) => `m${i}`);
  setEnv({ ...API, AI_MODELS: own.join() });
  let json: any = {};
  for (const id of ["a", "b"]) json = done(addCustomApiModel(json, "api:openai", id, []));
  assert.equal(ids(json).length, 50);
  for (const id of ["a", "m0", "gpt-6-luna"]) assert.deepEqual(done(addCustomApiModel(json, "api:openai", id, [])), json, id);
  assert.match(errorOf(addCustomApiModel(json, "api:openai", "c", [])), /list for OpenAI API is full: 50 models/);
  // .env grows: its models come first, and what has no room left waits, and can still go.
  setEnv({ ...API, AI_MODELS: [...own, "m45"].join() });
  assert.deepEqual(ids(json).slice(-2), ["m45", "a"]);
  assert.match(errorOf(addCustomApiModel(json, "api:openai", "b", [])), /is full/);
  assert.deepEqual(done(removeCustomApiModel(json, "api:openai", "b", [])).customModels, { "api:openai": ["a"] });
});

test("added models that .env leaves no room for are still listed, and can be removed", () => {
  setEnv(API);
  let json: any = {};
  for (const id of ["a", "b", "m0"]) json = done(addCustomApiModel(json, "api:openai", id, []));
  const custom = () => (householdAi(json, []) as any).choices.find((c: any) => c.key === "api:openai").customModels;
  assert.deepEqual(custom(), ["a", "b", "m0"].map((id) => ({ id, available: true })));
  const own = ids({}).length;
  setEnv({ ...API, OPENAI_MODELS: Array.from({ length: 50 - own }, (_, i) => `m${i}`).join() });
  assert.equal(ids(json).length, 50);
  assert.ok(listed(json).every((m: any) => m.source !== "settings"), "none of them can be picked");
  assert.deepEqual(custom(), ["a", "b"].map((id) => ({ id, available: false })), "m0 is .env's now");
  assert.match(errorOf(removeCustomApiModel(json, "api:openai", "m0", [])), /Only a model that was added here/);
  json = done(removeCustomApiModel(json, "api:openai", "a", []));
  assert.deepEqual(custom(), [{ id: "b", available: false }]);
  json = done(removeCustomApiModel(json, "api:openai", "b", []));
  assert.deepEqual(custom(), []);
  assert.deepEqual(json.customModels, { "api:openai": ["m0"] });
  assert.equal(ids(json).length, 50);
});

test("Pantry's own models and those from .env cannot be taken over or removed", () => {
  setEnv(API);
  const json = done(addCustomApiModel(null, "api:openai", "mine", []));
  assert.equal(listed(json).at(-1).source, "settings");
  setEnv({ ...API, OPENAI_MODELS: "mine,other" });
  assert.deepEqual(listed(json).filter((m: any) => m.id === "mine").map((m: any) => m.source), ["env"]);
  for (const id of ["mine", "other", "gpt-6-luna", "never-added", "", null, 5]) {
    assert.match(errorOf(removeCustomApiModel(json, "api:openai", id, [])), /Only a model that was added here can be removed/, String(id));
  }
  // .env lets go of it, and it is the household's again.
  setEnv(API);
  assert.deepEqual(done(removeCustomApiModel(json, "api:openai", "mine", [])), { customModels: { "api:openai": [] } });
});

test("models are added to an API provider that is on offer, and to nothing else", async () => {
  const subs = await checkSubscriptions();
  const both = (json: unknown, key: unknown, words: RegExp) => {
    assert.match(errorOf(addCustomApiModel(json, key, "mine", subs)), words, String(key));
    assert.match(errorOf(removeCustomApiModel(json, key, "mine", subs)), words, String(key));
  };
  const NOT_HERE = /only be added to or removed from an API provider that is set up in \.env/;
  const KEYS = { ...API, GEMINI_API_KEY: "k" };
  setEnv({ ...KEYS, AI_API_PROVIDERS: "openai", AI_SUB_PROVIDER: "claude" });
  const json = { enabledSubs: { claude: true }, customModels: { "subscription:claude": ["mine"], "api:gemini": ["mine"] } };
  for (const key of ["subscription:claude", "subscription:codex", "subscription:agy", "api:gemini", "api:anthropic", "api:nope", "openai", "__proto__", "", null, undefined, 5, {}]) both(json, key, NOT_HERE);
  assert.ok("prefs" in addCustomApiModel(json, "api:openai", "mine", subs));
  assert.ok(!ids(json).includes("mine"), "what one provider has is not another one's");
  const { choices } = householdAi(json, subs) as any;
  assert.ok(!choices.find((c: any) => c.key === "subscription:claude").models.some((m: any) => m.id === "mine"), "whatever is stored, a CLI gets none");

  for (const env of [KEYS, {}, { AI_MODE: "subscription", ...API, AI_API_PROVIDERS: "openai" }] as Record<string, string>[]) { // cannot be used, not set, or waiting for a CLI
    setEnv(env);
    both(null, "api:openai", NOT_HERE);
  }
  setEnv({ ...KEYS, AI_API_PROVIDERS: "openai,gemini" });
  for (const id of ["", " mine", "my model", "-x", "a?b", "a%2Fb", "x".repeat(121), null, undefined, 5, ["mine"]]) {
    assert.match(errorOf(addCustomApiModel(null, "api:openai", id, [])), /^That is not a model ID Pantry can use\. .*start with a dash\.$/, String(id));
  }
  assert.match(errorOf(addCustomApiModel(null, "api:gemini", "maker/model", [])), /For Gemini it is only letters/);
  assert.ok("prefs" in addCustomApiModel(null, "api:openai", "maker/model", []));
});

test("a model that a job is saved with stays until another one is saved", async () => {
  setEnv({ ...API, GEMINI_API_KEY: "k", AI_API_PROVIDERS: "openai,gemini" });
  let json = done(addCustomApiModel(null, "api:openai", "mine", []));
  json = done(addCustomApiModel(json, "api:openai", "spare", []));
  const pick = async (recipe: string, matcher: string, choice = "api:openai") => done(await save(json, { choice, recipe, matcher }));
  for (const [recipe, matcher, jobs] of [["mine", "gpt-6-luna", "Recipe"], ["gpt-6-luna", "mine", "Matcher"], ["mine", "mine", "Recipe and Matcher"]]) {
    json = await pick(recipe, matcher);
    assert.ok(errorOf(removeCustomApiModel(json, "api:openai", "mine", [])).startsWith(`mine is the saved ${jobs} model for OpenAI API. Pick and save another one there first`));
  }
  // Another provider in use makes no difference: switching back would bring up a model that is gone.
  json = await pick("gemini-3.8-flash", "gemini-3.8-flash", "api:gemini");
  assert.match(errorOf(removeCustomApiModel(json, "api:openai", "mine", [])), /saved Recipe and Matcher/);

  json = await pick("spare", "gpt-6-luna");
  const after = done(removeCustomApiModel(json, "api:openai", "mine", []));
  assert.deepEqual(after, { ...json, customModels: { "api:openai": ["spare"] } });
  aiPrefs = after;
  assert.match(errorOf(await generateRecipes(1, { choice: "api:openai", model: "mine" })), /not on the list for OpenAI/);
  nothingSent();
});

test("stored models that are damaged are passed over, and the rest counts", () => {
  setEnv({ ...API, GEMINI_API_KEY: "k", AI_API_PROVIDERS: "openai,gemini" });
  for (const customModels of [null, 5, "x", [], { "api:openai": 5 }, { "api:openai": "mine" }, { "api:openai": [5] }]) assert.equal(ids({ customModels }).length, 3, JSON.stringify(customModels));
  const json = { mode: "api", customModels: { "api:openai": 5, "api:gemini": ["a/b", "ok", "ok", "..", " x", "gemini-3.8-flash", "fine"] } };
  assert.deepEqual(ids(json, "api:gemini"), ["gemini-3.5-flash-lite", "gemini-3.8-flash", "ok", "fine"]);
  assert.equal(readAiPrefs(json).mode, "api");
  assert.deepEqual(done(addCustomApiModel(json, "api:gemini", "new", [])).customModels["api:gemini"], ["ok", "gemini-3.8-flash", "fine", "new"]);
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
    [{ choice: "subscription:codex" }, /turned off or not connected any more/],
    [{ choice: "api:gemini", model: "gemini-3.8-flash" }, /turned off or not connected any more/],
    [{ choice: "subscription:claude", model: "gpt-6-luna" }, /not on the list for Claude CLI/],
    [{ effort: "max" }, /does not have that effort level/],
    [{ choice: "subscription:claude", model: "haiku", effort: "low" }, /haiku does not have that effort level/],
  ] as const) {
    assert.match((await generateRecipes(1, opts) as { error: string }).error, words);
  }
  nothingSent();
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
    // Signed in with a key since it was last looked at: the check before the question finds out.
    cli.play({ auth: { loggedIn: true, authMethod: "api_key" } });
    await assert.rejects(generateRecipes(1), /not signed in to a subscription/);
    // And once that is known, the household is told so.
    await checkSubscriptions(["claude"], true);
    assert.match((await generateRecipes(1) as { error: string }).error, /set to Claude CLI, which is not connected\. .*Choose an available AI provider/);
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
