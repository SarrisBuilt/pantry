// Subscriptions per household: how a CLI is looked at, who turned it on, what
// that allows, and the forms that change it. The CLIs are stand-ins, the
// database is a map with row locks, and the network is a fake.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BASE_ENV, cliStub, jobDirs, makeTempDir, removeTempDir, usage } from "./test-cli-stubs.mjs";
import { FAKE_BOT, stubModules } from "./test-stubs.mjs";

stubModules({
  "@/lib/tenant": "export const withHouseholdScope = (id, fn) => globalThis.fakeScope(id, fn)",
  "@/lib/auth": "export const requireSession = () => globalThis.fakeSession()",
  "@/lib/instacart-bot.mjs": FAKE_BOT,
  "@prisma/client": "export const Prisma = {}",
  "next/cache": "export const revalidatePath = (p) => void globalThis.revalidated.push(p)",
});
const { checkSubscriptions } = await import("./ai.ts");
const { aiForHousehold, changeSubscription, householdAi, targetFor } = await import("./ai-prefs.ts");
const { findMatchesForItem, summaryLine } = await import("./find-matches.ts");
const { generateRecipes } = await import("./recipes.ts");
const { addApiModelAction, generateRecipesAction, refreshSubscriptionsAction, removeApiModelAction, saveAiPrefsAction, setSubscriptionAction } = await import("../app/actions.ts");

/* eslint-disable @typescript-eslint/no-explicit-any */
const RECIPE = {
  title: "Soup", dishType: "Soup", servings: 4, prepMinutes: 5, cookMinutes: 10, ingredients: [], stepSections: [], adultAppeal: "Warm",
  nutrition: { calories: 1, proteinG: 1, carbsG: 1, fatG: 1, fiberG: 1, sodiumMg: 1 },
};
/** Linked at Aldi. Finding it at Costco takes AI. */
const ITEM = {
  id: 1, name: "Rice", category: "Dry", favoriteStoreId: null, matchSuggestions: null,
  mappings: [{ id: 1, storeId: 1, matchKind: null, externalRef: "https://www.instacart.com/products/111-rice?retailerSlug=aldi", store: { id: 1, label: "Aldi", slug: "aldi", enabled: true } }],
};
const WHO = ["agy", "claude", "codex"] as const;
type Who = (typeof WHO)[number];
const g = globalThis as Record<string, any>;
const saved = { ...process.env };
const realFetch = globalThis.fetch;
const realError = console.error;
const HOME = 7, OTHER = 8;
let dir: string, clis: Record<Who, ReturnType<typeof cliStub>>, sent: any[], logged: string[], rows: Map<number, { aiPrefs: any }>;

const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const token = (inMs: number) => [part({ alg: "RS256" }), part({ exp: Math.floor((Date.now() + inMs) / 1_000), email: "owner@example.com" }), part("s")].join(".");
const signIn = (inMs = 86_400_000) =>
  writeFileSync(path.join(dir, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { access_token: token(inMs) } }), { mode: 0o600 });
const setEnv = (env: Record<string, string> = {}) => {
  const bins = Object.fromEntries(WHO.map((who) => [`${who.toUpperCase()}_BIN`, clis[who].bin]));
  process.env = { NODE_ENV: "test", ...BASE_ENV, HOME: dir, CODEX_HOME: dir, DATA_DIR: dir, ...bins, ...env };
};
const API = { OPENAI_API_KEY: "test-key-openai", ANTHROPIC_API_KEY: "test-key-anthropic", AI_API_PROVIDERS: "openai,anthropic" };

beforeEach(() => {
  dir = makeTempDir("subs");
  clis = Object.fromEntries(WHO.map((who) => {
    mkdirSync(path.join(dir, `bin-${who}`));
    return [who, cliStub(path.join(dir, `bin-${who}`), who, { recipes: [RECIPE] })];
  })) as typeof clis;
  signIn();
  setEnv();
  sent = [];
  logged = [];
  console.error = (...args) => void logged.push(args.join(" "));
  globalThis.fetch = (async (url, init) => {
    const body = JSON.parse(String(init!.body));
    sent.push(body);
    const text = JSON.stringify({ recipes: [RECIPE] });
    return Response.json(String(url).includes("anthropic") ? { content: [{ type: "text", text }] } : { choices: [{ message: { content: text } }] });
  }) as typeof fetch;

  // The database: a scope sees its own household only, and a row lock is held to the end of it.
  rows = new Map([[HOME, { aiPrefs: null }], [OTHER, { aiPrefs: null }]]);
  const locks = new Map<number, Promise<void>>();
  g.fakeScope = async (scope: number, fn: (tx: any) => Promise<unknown>) => {
    let release = () => {};
    const own = (id: number) => (id === scope && rows.get(id)) || assert.fail(`household ${id} is not visible to ${scope}`);
    const pause = () => new Promise((r) => setTimeout(r, 5));
    const tx = {
      $queryRaw: async (sql: TemplateStringsArray, id: number) => {
        assert.match(sql.join("?"), /"Household" WHERE id = \? FOR UPDATE/);
        const before = locks.get(id) ?? Promise.resolve();
        locks.set(id, before.then(() => new Promise<void>((r) => { release = r; })));
        await before;
        await pause();
      },
      household: {
        findUniqueOrThrow: async ({ where }: any) => { const row = structuredClone(own(where.id)); await pause(); return row; },
        update: async ({ where, data }: any) => { await pause(); Object.assign(own(where.id), JSON.parse(JSON.stringify(data))); },
      },
      item: { findMany: async () => [{ name: "Rice", onHand: 1 }], findUniqueOrThrow: async () => ITEM, update: async () => {} },
      store: { findMany: async () => [ITEM.mappings[0].store, { id: 2, label: "Costco", slug: "costco", enabled: true }] },
      itemMapping: { findUnique: async () => ITEM.mappings[0] },
      recipe: { findMany: async () => [], deleteMany: async () => {}, createMany: async () => {} },
    };
    try { return await fn(tx); } finally { await pause(); release(); }
  };
  g.fakeBot = {
    findAcrossStores: async (source: any, targets: any[], { exactOnly }: any) => {
      const aiError = exactOnly ? undefined : await source.describe("Rice").then(() => undefined, (err: Error) => err.message);
      return { source: { title: "Rice" }, results: targets.map(({ storeId }) => ({ storeId, noExact: true })), aiError };
    },
  };
  g.fakeSession = async () => ({ householdId: HOME });
  g.revalidated = [];
});
afterEach(() => {
  process.env = { ...saved };
  globalThis.fetch = realFetch;
  console.error = realError;
  removeTempDir(dir);
});

const prefs = () => rows.get(HOME)!.aiPrefs;
const form = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };
const toggle = (provider: string, on: boolean) => setSubscriptionAction(null, form({ provider, on: on ? "1" : "0" }));
const asked = () => WHO.flatMap((who) => clis[who].log().filter((l) => l.asked).map(() => who));
const keys = (ai: any) => ai.choices.map((c: any) => c.key);

// ---------------------------------------------------------------------------
// Looking at a CLI

test("a check tells what is connected, asks no question, and gives nothing personal away", async () => {
  const subs = await checkSubscriptions();
  assert.deepEqual(subs.map((s) => [s.provider, s.connected, s.note]), [["agy", true, ""], ["claude", true, ""], ["codex", true, ""]]);
  assert.deepEqual(asked(), []);
  const methods = clis.agy.log().flatMap((l) => (l.got ? [l.got.method] : []));
  assert.deepEqual(methods, ["initialize", "session/new"], "agy only opens a session");
  assert.deepEqual(clis.claude.log().map((l) => l.args), [["auth", "status"]]);
  assert.deepEqual(clis.codex.log().map((l) => l.args), [["login", "status"]]);
  assert.deepEqual(jobDirs(dir), []);
  // The stand-ins know an address and a token. Neither those nor a path comes back.
  const all = JSON.stringify(subs);
  for (const secret of ["owner@example.com", token(0).slice(0, 12), dir, "auth.json", "test-key"]) assert.ok(!all.includes(secret), secret);
});

test("agy offers what it lists itself, without other makers' models and Orchestrators", async () => {
  const models = [
    { name: "Gemini Neon (XHigh)", modelId: "gemini-neon-xhigh" }, { name: "Gemini Neon (Low)", modelId: "gemini-neon-low" },
    { name: "Gemini Orchestrator", modelId: "gemini-9" }, { name: "Gemini Plain", modelId: "gemini-orchestrator" },
    { name: "Other Maker", modelId: "other-1" }, { modelId: 5 }, null, { name: "Gemini \u0007", modelId: "gemini-bell" },
  ];
  clis.agy.play({ models });
  const [{ choice }] = await checkSubscriptions(["agy"]);
  assert.deepEqual(choice!.models, models.slice(0, 2).map(({ name, modelId }) => ({ id: modelId, label: name, efforts: [], defaultEffort: "", source: "live" })));
  assert.deepEqual([choice!.recipeModel, choice!.recipeEffort], ["gemini-neon-xhigh", ""], "the usual default is not there");
  // By name or by id, .env names the same model.
  for (const AI_MODEL of ["Gemini Neon (Low)", "gemini-neon-low"]) {
    setEnv({ AI_PROVIDER: "agy", AI_MODEL });
    assert.equal((await checkSubscriptions(["agy"]))[0].choice!.recipeModel, "gemini-neon-low");
  }
});

test("a CLI that cannot be shown to be connected is not, and no list of models makes up for it", async () => {
  const cases: [Who, Record<string, unknown>, RegExp][] = [
    ["agy", { models: [] }, /does not offer/], ["agy", { models: undefined }, /does not offer/],
    ["agy", { models: [{ name: "Other Maker", modelId: "other-1" }] }, /does not offer/],
    ["agy", { tier: { id: "gemini-api-key" } }, /not signed in to a subscription plan/],
    ["agy", { usage: "no json" }, /Could not read how much/], ["agy", { usageExit: 1 }, /Could not read how much/],
    ["agy", { flags: [] }, /could not be shown to run without tools/],
    ["claude", { auth: { loggedIn: true, authMethod: "api_key", email: "owner@example.com" } }, /not signed in to a subscription/],
    ["claude", { flags: ["--tools"] }, /could not be shown to run without tools/],
    ["codex", { auth: "Logged in using an API key - sk-not-a-real-one" }, /not signed in to a subscription/],
  ];
  setEnv({ AI_SUB_PROVIDERS: "agy,claude,codex" });
  for (const [who, play, words] of cases) {
    clis[who].play(play);
    const [sub] = await checkSubscriptions([who], true);
    assert.deepEqual([sub.connected, sub.choice], [false, null], JSON.stringify(play));
    assert.match(sub.note, words);
    assert.doesNotMatch(sub.note, /nothing was sent|example\.com|sk-not/);
    assert.deepEqual(keys(householdAi(null, [sub])), [], "nothing to pick");
    clis[who].play();
  }
  assert.doesNotMatch(logged.join(), /example\.com|sk-not/);
  // An empty plan is still a connected one, which will say so when it is asked.
  clis.agy.play({ usage: usage(0) });
  assert.equal((await checkSubscriptions(["agy"], true))[0].connected, true);

  signIn(12 * 60_000); // not enough for the longest run and the margin
  assert.match((await checkSubscriptions(["codex"], true))[0].note, /about to renew its sign-in\. Run codex once/);
  mkdirSync(path.join(dir, ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(path.join(dir, ".gemini", "antigravity-cli", "settings.json"), '{"modelProvider":"gemini"}');
  assert.match((await checkSubscriptions(["agy"], true))[0].note, /not signed in to a subscription/);
  // A bad setting is that program's own problem, unless .env uses the program.
  setEnv({ CLAUDE_BIN: "claude; ls", CODEX_BIN: "/nowhere/codex" });
  const [, claude, codex] = await checkSubscriptions();
  assert.match(claude.note, /^CLAUDE_BIN in \.env must be a program name/);
  assert.match(codex.note, /could not be started/);
  assert.doesNotMatch(codex.note, /nowhere/);
});

test("whatever a program writes, no path, address or token of it reaches the page or the log", async () => {
  const jwt = `eyJ${"hbGciOiJSUzI1NiJ9"}.eyJleHAiOjF9.c2lnbmF0dXJl`;
  const leak = `Error at /home/example-user/.auth for user@example.com access_token=${jwt} opaque-secret-1`;
  const all: [Who, Record<string, unknown>][] = [
    ["claude", { auth: leak }], ["claude", { auth: { loggedIn: false, authMethod: leak, subscriptionType: leak } }], ["claude", { helpExit: 1, flags: [leak] }],
    ["claude", { lines: [{ type: "result", is_error: true, subtype: leak, result: leak }], stderr: leak, exit: 1 }],
    ["claude", { lines: [{ type: "assistant", message: { content: [{ type: "tool_use", name: leak }] } }] }],
    ["codex", { auth: leak }], ["codex", { auth: leak, authExit: 1 }], ["codex", { lines: [{ type: "turn.failed", error: { message: leak } }], stderr: leak, exit: 1 }],
    ["codex", { lines: [{ type: "item.started", item: { type: leak } }] }],
    ["agy", { usage: leak }], ["agy", { usage: leak, usageExit: 1 }], ["agy", { tier: { id: leak } }], ["agy", { models: [{ name: leak, modelId: leak }] }],
    ["agy", { stderr: leak, exit: 1 }], ["agy", { stopReason: leak, chunks: [["m", leak]] }],
    ["agy", { tool: { sessionUpdate: "tool_call", status: "in_progress", title: leak } }],
  ];
  const models: Record<Who, string> = { agy: "gemini-helium-high", claude: "opus", codex: "gpt-6-astra" };
  const { generateStructuredJson } = await import("./ai.ts");
  const { z } = await import("zod");
  for (const [who, play] of all) {
    clis[who].play(play);
    logged = [];
    const probed = JSON.stringify(await checkSubscriptions([who], true));
    const shown = await generateStructuredJson({
      role: "recipe", name: "n", system: "S", user: "U", schema: z.object({ ok: z.boolean() }), maxTokens: 9,
      target: { mode: "subscription", provider: who, model: models[who], effort: who === "agy" ? "" : "default" },
    }).then(() => assert.fail("should have failed"), (err: Error) => err.message);
    assert.ok(logged.length > 0, "the log has something to say");
    for (const text of [probed, shown, logged.join("\n")]) {
      assert.doesNotMatch(text, /example-user|user@example\.com|access_token|eyJ|c2lnbmF0|opaque-secret/, JSON.stringify([who, Object.keys(play)]));
    }
    for (const line of logged) assert.match(line, new RegExp(`^\\[ai\\] ${who}: [a-z_]+(?:: .{1,200})?$`));
    clis[who].play();
  }
  // Nor does the place of a program that is not there.
  logged = [];
  process.env.CLAUDE_BIN = "/home/example-user/.auth/claude";
  assert.doesNotMatch(JSON.stringify(await checkSubscriptions(["claude"])), /example-user/);
  assert.doesNotMatch(logged.join(), /example-user/);
});

test("an answer is kept for some seconds, shared while it is on its way, and renewed on request", async () => {
  const checks = () => clis.claude.log().length;
  await Promise.all([checkSubscriptions(["claude"]), checkSubscriptions(["claude"], true), checkSubscriptions(["claude"])]);
  await checkSubscriptions(["claude"]);
  assert.equal(checks(), 1);
  clis.claude.play({ auth: { loggedIn: false } });
  assert.equal((await checkSubscriptions(["claude"]))[0].connected, true);
  assert.equal((await checkSubscriptions(["claude"], true))[0].connected, false);
  assert.equal(checks(), 2);
});

// ---------------------------------------------------------------------------
// On or off

test("what the household says beats .env, .env beats nothing, and nothing means off", async () => {
  const on = async (enabledSubs: unknown, env: Record<string, string>) => {
    setEnv({ ...API, ...env });
    return keys(await aiForHousehold({ route: "api:openai", enabledSubs })).includes("subscription:claude");
  };
  const NAMED = [{ AI_SUB_PROVIDER: "claude" }, { AI_SUB_PROVIDERS: "codex,claude" }];
  // Each line is what holds after a restart with that .env: all of it is read again every time.
  for (const env of NAMED) {
    assert.equal(await on(undefined, env), true);
    assert.equal(await on({ codex: false }, env), true, "about another one");
    assert.equal(await on({ claude: false }, env), false, "still off, though .env names it");
  }
  assert.equal(await on(undefined, {}), false, "installed and signed in is not enough");
  assert.equal(await on({ claude: true }, {}), true, "still on, though .env does not name it");
  assert.equal(await on({ claude: false }, {}), false);
  for (const odd of ["true", 1, null, {}]) assert.equal(await on({ claude: odd }, NAMED[0]), false, `${JSON.stringify(odd)} is not a yes`);
  assert.equal(await on("broken", NAMED[0]), true);
  // On is not enough either: it has to be connected.
  clis.claude.play({ auth: { loggedIn: false } });
  await checkSubscriptions(["claude"], true);
  assert.equal(await on({ claude: true }, NAMED[0]), false);
});

test("only the CLIs that are on are started for a household", async () => {
  await aiForHousehold(null);
  setEnv(API);
  await aiForHousehold({ enabledSubs: { codex: false } });
  assert.deepEqual(WHO.map((who) => clis[who].log().length), [0, 0, 0]);
  await aiForHousehold({ enabledSubs: { codex: true } });
  assert.deepEqual([clis.agy.log().length, clis.claude.log().length], [0, 0]);
  assert.ok(clis.codex.log().length > 0);
});

test("turned off, the saved provider pauses AI and nothing takes its place", async () => {
  setEnv({ ...API, AI_SUB_PROVIDER: "codex" });
  assert.equal((await toggle("claude", true)).ok, true);
  const save = await saveAiPrefsAction(null, form({ choice: "subscription:claude", recipe: "opus", recipeEffort: "xhigh", matcher: "haiku" }));
  assert.equal(save.ok, true, save.message);
  assert.ok("recipes" in (await generateRecipes(HOME)));
  assert.deepEqual(asked(), ["claude"]);

  assert.deepEqual(await toggle("claude", false), { ok: true, message: "Claude CLI is off." });
  const ai = await aiForHousehold(prefs());
  assert.ok(ai.state === "unavailable");
  assert.match(ai.error, /set to Claude CLI, which is turned off\. Choose an available AI provider in Stores & settings/);
  assert.deepEqual(keys(ai), ["subscription:codex", "api:openai", "api:anthropic"], "what can be picked instead");
  // Not even when a page that was open before asks for one of the others.
  for (const pick of [{}, { choice: "subscription:claude" }, { choice: "api:openai" }, { choice: "subscription:codex" }]) {
    assert.deepEqual(await generateRecipes(HOME, pick), { error: ai.error });
  }
  assert.deepEqual([asked(), sent], [["claude"], []]);

  // Its picks are kept for when it is on again.
  await toggle("claude", true);
  const back = await aiForHousehold(prefs());
  assert.ok(back.state === "ready");
  assert.deepEqual([back.key, back.recipeModel, back.recipeEffort, back.matcherModel, back.matcherEffort], ["subscription:claude", "opus", "xhigh", "haiku", ""]);
});

test("off is off as well when .env starts with that CLI and nothing was ever saved", async () => {
  setEnv({ ...API, AI_SUB_PROVIDER: "claude" });
  await toggle("claude", false);
  const ai = await aiForHousehold(prefs());
  assert.ok(ai.state === "unavailable");
  assert.match(ai.error, /which is turned off/);
  assert.deepEqual(await generateRecipes(HOME), { error: ai.error });
  assert.deepEqual([asked(), sent], [[], []]);
});

/** Both jobs run on this CLI and model, and no API is called. */
async function assertRunsOn(who: Who, model: string) {
  const before = clis[who].log().filter((l) => l.asked).length;
  const made = await generateRecipes(HOME);
  assert.ok("recipes" in made, JSON.stringify(made));
  const sum = await findMatchesForItem(HOME, 1);
  assert.equal(sum.aiOff, undefined);
  const runs = clis[who].log().filter((l) => l.asked).slice(before);
  assert.deepEqual(runs.map((l) => l.args[l.args.indexOf(who === "codex" ? "-m" : "--model") + 1]), [model, model]);
  assert.deepEqual(sent, [], "no API");
}

test("AI_MODE=subscription is met by a CLI the household has on, once .env does not name one any more", async () => {
  const MODE = { AI_MODE: "subscription" };
  for (const rest of [{}, { OPENAI_API_KEY: "test-key-openai" }, API] as Record<string, string>[]) {
    const later = { ...rest, ...MODE };
    const ways: [string, () => Promise<unknown>][] = [
      ["turned on here first", async () => { setEnv(later); assert.equal((await aiForHousehold(null)).state, "invalid"); await toggle("claude", true); }],
      ["off and on again", async () => { setEnv({ ...later, AI_SUB_PROVIDER: "claude" }); await toggle("claude", false); await toggle("claude", true); }],
      ["saved while .env named it", async () => {
        setEnv({ ...later, AI_SUB_PROVIDER: "claude" });
        await toggle("claude", true);
        await saveAiPrefsAction(null, form({ choice: "subscription:claude", recipe: "sonnet", matcher: "sonnet" }));
      }],
      ["on, without a word about which one to use", async () => { rows.get(HOME)!.aiPrefs = { enabledSubs: { claude: true } }; }],
    ];
    for (const [how, set] of ways) {
      rows.get(HOME)!.aiPrefs = null;
      await set();
      setEnv(later);
      const ai: any = await aiForHousehold(prefs());
      assert.deepEqual([ai.state, ai.key], ["ready", "subscription:claude"], how);
      await assertRunsOn("claude", "sonnet");
      // Another one next to it changes nothing about that.
      await toggle("codex", true);
      assert.equal(((await aiForHousehold(prefs())) as any).key, "subscription:claude", how);
    }
  }
});

test("AI_MODE=subscription without any CLI on stops, whatever key there is", async () => {
  setEnv({ ...API, AI_MODE: "subscription" });
  const stopped = async (json: unknown, state: string, words: RegExp) => {
    rows.get(HOME)!.aiPrefs = json;
    const ai: any = await aiForHousehold(json);
    assert.equal(ai.state, state);
    assert.match(ai.error, words);
    for (const pick of [{}, { choice: "api:openai" }]) assert.deepEqual(await generateRecipes(HOME, pick), { error: ai.error });
    const sum = await findMatchesForItem(HOME, 1);
    assert.ok(summaryLine(sum).endsWith(ai.error));
  };
  const none = /AI_MODE is subscription, but no subscription CLI is set up in \.env or turned on/;
  for (const json of [null, { enabledSubs: { claude: false } }, { enabledSubs: { claude: false }, route: "subscription:claude", mode: "subscription" }]) await stopped(json, "invalid", none);
  // Several on and none picked: it is not up to Pantry which plan is used.
  await stopped({ enabledSubs: { claude: true, codex: true } }, "unavailable", /No AI provider is picked yet/);
  // On, and not signed in.
  clis.claude.play({ auth: { loggedIn: false } });
  await checkSubscriptions(["claude"], true);
  await stopped({ enabledSubs: { claude: true } }, "unavailable", /set to Claude CLI, which is not connected/);
  assert.deepEqual([asked(), sent], [[], []]);
  // Another mistake in .env is still one.
  setEnv({ AI_MODE: "free" });
  await stopped({ enabledSubs: { codex: true }, route: "subscription:codex" }, "invalid", /must be api or subscription/);
});

/** The two defaults and the added models of each choice, by route. */
const offered = async () => {
  const ai: any = await aiForHousehold(prefs());
  return Object.fromEntries(ai.choices.map((c: any) => [c.key, [c.recipeModel, c.matcherModel, c.models.filter((m: any) => m.source === "env").map((m: any) => m.id)]]));
};

test("the shared model settings are about the CLI a household turned on, when .env names none", async () => {
  setEnv({ AI_MODEL: "opus", AI_MODELS: "custom-claude" });
  await toggle("claude", true);
  assert.deepEqual(await offered(), { "subscription:claude": ["opus", "opus", ["custom-claude"]] });
  await assertRunsOn("claude", "opus");
  assert.ok("recipes" in (await generateRecipes(HOME, { model: "custom-claude" })));

  // One job each, an effort, and what a custom model takes. A provider's own comes first.
  setEnv({ AI_MODEL: "opus", AI_MATCHER_MODEL: "haiku", AI_EFFORT: "low", CLAUDE_MODELS: "mine", CLAUDE_CUSTOM_EFFORTS: "max", CLAUDE_EFFORT: "xhigh" });
  assert.deepEqual(await offered(), { "subscription:claude": ["opus", "haiku", ["mine"]] });
  const ai: any = await aiForHousehold(prefs());
  assert.deepEqual([ai.recipeEffort, ai.models.at(-1).efforts], ["xhigh", ["default", "max"]]);

  // The others are left alone, also when a name could be anybody's.
  setEnv({ AI_MODEL: "custom-claude", AI_MODELS: "more" });
  for (const who of ["codex", "agy"]) assert.equal((await toggle(who, true)).ok, true);
  assert.deepEqual(await offered(), {
    "subscription:agy": ["gemini-helium-high", "gemini-helium-high", []], "subscription:claude": ["custom-claude", "custom-claude", ["custom-claude", "more"]],
    "subscription:codex": ["gpt-6-astra", "gpt-6-astra", []],
  });
});

test("next to an API key, only the AI_SUB_ settings are about the CLI", async () => {
  setEnv({ ...API, AI_MODEL: "for-openai", AI_MODELS: "o-1", AI_SUB_MODEL: "opus", AI_SUB_MODELS: "custom-claude" });
  await toggle("claude", true);
  const { "subscription:claude": claude, "api:openai": openai } = await offered();
  assert.deepEqual([claude, openai], [["opus", "opus", ["custom-claude"]], ["for-openai", "for-openai", ["for-openai", "o-1"]]]);
  setEnv({ ...API, AI_SUB_RECIPE_MODEL: "haiku", AI_SUB_MATCHER_MODEL: "opus" });
  assert.deepEqual((await offered())["subscription:claude"], ["haiku", "opus", []]);
  const out = await generateRecipesAction(null, form({ choice: "subscription:claude" }));
  assert.equal(out.ok, true, out.message);
  assert.deepEqual([asked(), sent], [["claude"], []]);
  // Named in .env, another CLI has them.
  setEnv({ ...API, AI_SUB_PROVIDER: "codex", AI_SUB_MODEL: "gpt-5.6-luna", AI_SUB_MODELS: "x-1" });
  const both = await offered();
  assert.deepEqual([both["subscription:codex"], both["subscription:claude"]], [["gpt-5.6-luna", "gpt-5.6-luna", ["x-1"]], ["sonnet", "sonnet", []]]);
});

test("a shared model that cannot be meant for a CLI is passed over, and does not get in its way", async () => {
  for (const [AI_MODEL, who, model] of [
    ["opus", "codex", "gpt-6-astra"], ["claude-opus-5-6", "codex", "gpt-6-astra"], ["opus", "agy", "gemini-helium-high"], ["Gemini Orchestrator", "agy", "gemini-helium-high"],
    ["gpt-6-astra", "claude", "sonnet"], ["--dangerously-skip-permissions", "claude", "sonnet"], ["claude-opus-5-6", "claude", "claude-opus-5-6"], ["Gemini Neon (Medium)", "agy", "gemini-neon-medium"],
  ] as const) {
    rows.get(HOME)!.aiPrefs = null;
    setEnv({ AI_MODEL, AI_MODELS: AI_MODEL });
    assert.equal((await toggle(who, true)).ok, true, `${who} ${AI_MODEL}`);
    const ai: any = await aiForHousehold(prefs());
    assert.deepEqual([ai.state, ai.key, ai.recipeModel, ai.matcherModel], ["ready", `subscription:${who}`, model, model], `${who} ${AI_MODEL}`);
    if (who !== "agy") await assertRunsOn(who, model);
    else assert.ok("recipes" in (await generateRecipes(HOME)));
  }
});

test("a CLI's own effort that only a shared model takes does not cut off the CLI that has that model", async () => {
  const env = { AI_MODE: "subscription", AI_SUB_MODEL: "custom-codex", CODEX_CUSTOM_EFFORTS: "minimal", CODEX_EFFORT: "minimal" };
  setEnv({ ...env, AI_SUB_PROVIDER: "codex" });
  await toggle("codex", true);
  setEnv(env); // AI_SUB_PROVIDER removed
  const [sub] = await checkSubscriptions(["codex"], true);
  assert.deepEqual([sub.connected, sub.note, sub.alone], [true, "", null]);
  const ai: any = await aiForHousehold(prefs());
  assert.deepEqual([ai.state, ai.key, ai.recipeModel, ai.recipeEffort, ai.matcherModel, ai.matcherEffort], ["ready", "subscription:codex", "custom-codex", "minimal", "custom-codex", "minimal"]);
  await assertRunsOn("codex", "custom-codex");
  assert.ok(clis.codex.log().findLast((l) => l.asked).args.includes('model_reasoning_effort="minimal"'));

  // With claude in use the shared model is claude's. Codex does not get it, and has nothing to offer on its own.
  rows.get(HOME)!.aiPrefs = { enabledSubs: { claude: true, codex: true }, route: "subscription:claude", mode: "subscription" };
  assert.deepEqual(await offered(), { "subscription:claude": ["custom-codex", "custom-codex", ["custom-codex"]] });
  // Without the effort that needs it, codex is back with its own models.
  setEnv({ ...env, CODEX_EFFORT: "" });
  assert.deepEqual((await offered())["subscription:codex"], ["gpt-6-astra", "gpt-6-astra", []]);
});

/** Neither job runs, nobody is asked anything, and both say the same thing about why. */
async function assertPaused(why: RegExp) {
  const before = [asked().length, sent.length];
  const ai = await aiForHousehold(prefs());
  assert.ok(ai.state === "unavailable", JSON.stringify(ai));
  assert.match(ai.error, why);
  assert.deepEqual(await generateRecipes(HOME), { error: ai.error });
  const sum = await findMatchesForItem(HOME, 1);
  assert.deepEqual([sum.needsAi, sum.aiOff, sum.aiError], [["Costco"], ai.error, undefined]);
  assert.ok(summaryLine(sum).endsWith(ai.error));
  assert.deepEqual([asked().length, sent.length], before, "nobody was asked");
}

test("turned off while only .env named it, it stays the one to wait for, also once .env has nothing but an API key", async () => {
  const KEY = { OPENAI_API_KEY: "test-key-openai" };
  for (const named of [{ AI_SUB_PROVIDER: "claude" }, { AI_SUB_PROVIDERS: "claude,codex" }, { AI_PROVIDER: "claude" }] as Record<string, string>[]) {
    rows.get(HOME)!.aiPrefs = null;
    setEnv({ ...KEY, ...named });
    assert.equal((await aiForHousehold(prefs())).state, "ready");
    await toggle("claude", false);
    assert.deepEqual(prefs(), { enabledSubs: { claude: false }, route: "subscription:claude", mode: "subscription" });
    await assertPaused(/set to Claude CLI, which is turned off/);
    setEnv(KEY); // edited, and restarted
    await assertPaused(/set to Claude CLI, which is turned off/);
  }
  // Until somebody picks the API on purpose.
  assert.equal((await saveAiPrefsAction(null, form({ choice: "api:openai", recipe: "gpt-6-luna", matcher: "gpt-6-luna" }))).ok, true);
  assert.ok("recipes" in (await generateRecipes(HOME)));
  await findMatchesForItem(HOME, 1);
  assert.deepEqual([asked(), sent.length], [[], 2]);
});

test("a form from before, or one made up, cannot bring in a provider that is not on offer", async () => {
  const GPT = { recipe: "gpt-6-luna", matcher: "gpt-6-luna" }, CLAUDE = { recipe: "opus", matcher: "opus" };
  const SUB = { AI_SUB_PROVIDER: "codex" }, KEY = { OPENAI_API_KEY: "test-key-openai" };
  const before = { route: "subscription:codex", mode: "subscription" };
  const cases: [string, Record<string, string>, unknown, Record<string, string>][] = [
    ["turned off", SUB, before, { choice: "subscription:claude", ...CLAUDE }],
    ["not connected", SUB, { ...before, enabledSubs: { claude: true } }, { choice: "subscription:claude", ...CLAUDE }],
    ["not set", SUB, before, { choice: "api:openai", ...GPT }],
    ["left out by AI_PROVIDER", { ...KEY, AI_PROVIDER: "codex" }, before, { choice: "api:openai", ...GPT }],
    ["left out by AI_API_PROVIDERS", { ...API, ...SUB, AI_API_PROVIDERS: "anthropic" }, before, { choice: "api:openai", ...GPT }],
    ["left out by AI_MODE", { ...KEY, ...SUB, AI_MODE: "subscription" }, before, { choice: "api:openai", ...GPT }],
    ["nothing at all", {}, null, { choice: "api:openai", ...GPT }],
    ["the line that only says to pick one", SUB, before, { choice: "", ...GPT }],
    ["unknown", SUB, before, { choice: "api:somebody", ...GPT }],
  ];
  for (const [what, env, saved, fields] of cases) {
    clis.claude.play(what === "not connected" ? { auth: { loggedIn: false } } : undefined);
    await checkSubscriptions(["claude"], true);
    setEnv(env);
    rows.get(HOME)!.aiPrefs = saved;
    assert.deepEqual(await saveAiPrefsAction(null, form(fields)), { ok: false, message: "That AI provider is not available any more. Reload the page and try again." }, what);
    assert.deepEqual(prefs(), saved, `${what}: nothing is saved`);
    if (fields.choice) assert.equal((await generateRecipesAction(null, form({ choice: fields.choice }))).ok, false, what);
  }
  assert.deepEqual([asked(), sent], [[], []], "and nobody else is asked");
});

test("turning off one that is not in use does not change which one is", async () => {
  setEnv({ ...API, AI_SUB_PROVIDERS: "claude,codex" });
  await toggle("codex", false);
  assert.deepEqual(prefs(), { enabledSubs: { codex: false } });
  assert.equal(((await aiForHousehold(prefs())) as any).key, "subscription:claude");
  setEnv({ ...API, AI_SUB_PROVIDERS: "claude,codex", AI_MODE: "api" });
  await toggle("claude", false);
  assert.equal(((await aiForHousehold(prefs())) as any).key, "api:openai");
});

test("a household that once saved only a mode goes on where there is no doubt, and is asked where there is", async () => {
  const SUBS = { AI_SUB_PROVIDERS: "claude,codex" };
  const api = (name: string) => ({ [`api:${name}`]: { recipe: "x" } });
  const doubt: [Record<string, string>, unknown][] = [
    [API, { mode: "api" }], [API, { mode: "api", models: {} }], [API, { mode: "api", models: api("openai") }],
    [{ ...API, ...SUBS }, { mode: "subscription" }], [{ ...API, ...SUBS }, { mode: "api" }],
    // One provider now, and models that say it was another, or that it could have been.
    [{ OPENAI_API_KEY: "k" }, { mode: "api", models: api("anthropic") }], [{ OPENAI_API_KEY: "k" }, { mode: "api", models: { ...api("openai"), ...api("gemini") } }],
  ];
  for (const [env, old] of doubt) {
    setEnv(env);
    rows.get(HOME)!.aiPrefs = old;
    await assertPaused(/saved AI mode \((?:API|Subscription)\) does not say which of several providers to use\. Choose an available AI provider/);
  }
  for (const [env, old, key] of [
    [{ OPENAI_API_KEY: "k", ...SUBS }, { mode: "api" }, "api:openai"], [{ ...API, AI_SUB_PROVIDER: "codex" }, { mode: "subscription", models: api("gemini") }, "subscription:codex"],
    [{ OPENAI_API_KEY: "k" }, { mode: "api", models: api("openai") }, "api:openai"],
  ] as const) {
    setEnv(env);
    assert.equal(((await aiForHousehold(old)) as any).key, key);
  }
  // Turned off, the one it was on is written down for it as well.
  setEnv({ ...API, AI_SUB_PROVIDER: "codex" });
  rows.get(HOME)!.aiPrefs = { mode: "subscription" };
  await toggle("codex", false);
  setEnv(API);
  await assertPaused(/set to Codex CLI, which is turned off/);
});

test("without anything in .env, the first CLI turned on is used, and turning it off does not move on to the next", async () => {
  assert.deepEqual(await aiForHousehold(null), { state: "disabled" });
  await toggle("codex", true);
  await toggle("claude", true);
  assert.deepEqual(prefs(), { enabledSubs: { codex: true, claude: true }, route: "subscription:codex", mode: "subscription" });
  assert.ok("recipes" in (await generateRecipes(HOME)));
  await toggle("codex", false);
  assert.equal((await aiForHousehold(prefs())).state, "unavailable");
  await toggle("claude", false);
  assert.equal((await aiForHousehold(prefs())).state, "unavailable");
  assert.deepEqual(asked(), ["codex"]);
});

test("next to an API provider, turning a CLI on does not change who answers", async () => {
  setEnv(API);
  await toggle("claude", true);
  const ai = await aiForHousehold(prefs());
  assert.deepEqual([(ai as any).key, keys(ai)], ["api:openai", ["subscription:claude", "api:openai", "api:anthropic"]]);
});

// ---------------------------------------------------------------------------
// Picking

test("one batch can go to any provider that is on, at any effort its model has", async () => {
  setEnv({ ...API, AI_SUB_PROVIDERS: "agy,claude,codex" });
  const last = (who: Who) => clis[who].log().filter((l) => l.args && !l.check).at(-1).args as string[];
  const make = async (choice: string, model: string, effort = "") => {
    const out = await generateRecipesAction(null, form({ choice, model, effort }));
    assert.equal(out.ok, true, out.message);
  };
  await make("subscription:claude", "sonnet", "max");
  assert.deepEqual(last("claude").slice(-4), ["--effort", "max", "--model", "sonnet"]);
  await make("subscription:claude", "haiku");
  assert.ok(!last("claude").includes("--effort"));
  await make("subscription:codex", "gpt-6-astra", "ultra");
  assert.ok(last("codex").includes('model_reasoning_effort="ultra"'));
  await make("subscription:agy", "gemini-neon-medium");
  assert.equal(clis.agy.log().findLast((l) => l.got?.method === "session/set_model").got.params.modelId, "gemini-neon-medium");
  assert.deepEqual(sent, []);
  await make("api:openai", "gpt-6.2-sol", "xhigh");
  await make("api:anthropic", "claude-opus-5-6", "max");
  await make("api:anthropic", "claude-haiku-4-5");
  assert.deepEqual(sent.map((b) => [b.model, b.reasoning_effort ?? b.output_config?.effort]), [["gpt-6.2-sol", "xhigh"], ["claude-opus-5-6", "max"], ["claude-haiku-4-5", undefined]]);
  assert.equal(prefs(), null, "none of it changes what is saved");
});

test("a pick that is off, unknown or out of date is refused before anything is asked", async () => {
  setEnv({ ...API, AI_SUB_PROVIDERS: "claude,codex" });
  await toggle("codex", false);
  const refused: [Record<string, string>, RegExp][] = [
    [{ choice: "subscription:codex", model: "gpt-6-astra", effort: "low" }, /turned off or not connected/],
    [{ choice: "subscription:agy", model: "gemini-neon-medium" }, /turned off or not connected/],
    [{ choice: "api:gemini", model: "gemini-3.8-flash" }, /turned off or not connected/],
    [{ choice: "claude" }, /turned off or not connected/],
    [{ choice: "api:openai", model: "opus" }, /not on the list for OpenAI/],
    [{ choice: "subscription:claude", model: "--dangerously-skip-permissions" }, /not on the list for Claude CLI/],
    [{ choice: "subscription:claude", model: "opus", effort: "ultra" }, /does not have that effort level/],
    [{ choice: "subscription:claude", model: "opus", effort: 'low" --x' }, /does not have that effort level/],
    [{ choice: "subscription:claude", model: "haiku", effort: "high" }, /does not have that effort level/],
  ];
  for (const [pick, words] of refused) {
    const out = await generateRecipesAction(null, form(pick));
    assert.equal(out.ok, false);
    assert.match(out.message, words, JSON.stringify(pick));
  }
  assert.deepEqual([asked(), sent], [[], []]);
  const ai = await aiForHousehold(prefs());
  assert.ok(ai.state === "ready");
  const settled = targetFor(ai, "matcher");
  assert.ok("target" in settled && Object.isFrozen(settled.target));
  assert.deepEqual(settled.target, { mode: "subscription", provider: "claude", model: "sonnet", effort: "high" });
});

test("a saved effort that the model does not have any more gives way to the model's own", async () => {
  setEnv({ AI_PROVIDER: "claude", CLAUDE_EFFORT: "low" });
  const ai: any = await aiForHousehold({ models: { "subscription:claude": { recipe: "opus", recipeEffort: "ultra", matcher: "haiku", matcherEffort: "max" } } });
  assert.deepEqual([ai.recipeModel, ai.recipeEffort, ai.matcherModel, ai.matcherEffort], ["opus", "low", "haiku", ""]);
});

// ---------------------------------------------------------------------------
// The forms

test("no action does anything without a session", async () => {
  g.fakeSession = async () => { throw new Error("redirected to /login"); };
  g.fakeScope = () => assert.fail("no database either");
  const actions = [
    () => toggle("claude", true), () => refreshSubscriptionsAction(), () => generateRecipesAction(null, form({})),
    () => saveAiPrefsAction(null, form({ choice: "subscription:claude", recipe: "opus", matcher: "opus" })),
    () => addApiModelAction(null, form({ choice: "api:openai", model: "mine" })), () => removeApiModelAction(null, form({ choice: "api:openai", model: "mine" })),
  ];
  for (const act of actions) await assert.rejects(act(), /redirected to \/login/);
  assert.deepEqual(WHO.map((who) => clis[who].log().length + clis[who].probes().length), [0, 0, 0]);
});

test("a form changes the household of the session, whatever it says itself", async () => {
  await setSubscriptionAction(null, form({ provider: "claude", on: "1", householdId: String(OTHER), id: String(OTHER) }));
  assert.equal(prefs().enabledSubs.claude, true);
  assert.equal(rows.get(OTHER)!.aiPrefs, null);
  assert.deepEqual(g.revalidated, ["/settings", "/recipes"]);
  g.fakeSession = async () => ({ householdId: OTHER });
  assert.equal((await aiForHousehold(rows.get(OTHER)!.aiPrefs)).state, "disabled");
  assert.match((await refreshSubscriptionsAction()).message, /3 connected/);
});

test("only a connected CLI can be turned on, and any can be turned off", async () => {
  clis.claude.play({ auth: { loggedIn: false } });
  const out = await toggle("claude", true);
  assert.equal(out.ok, false);
  assert.match(out.message, /^Claude CLI stays off: it is not connected\. Claude CLI is not signed in/);
  assert.equal(prefs(), null);
  const before = clis.claude.log().length;
  assert.equal((await toggle("claude", false)).ok, true);
  assert.equal(clis.claude.log().length, before, "off does not wait for the program");
  for (const provider of ["openai", "", "__proto__"]) assert.match((await toggle(provider, true)).message, /not a subscription Pantry knows/);
  assert.deepEqual(prefs(), { enabledSubs: { claude: false } });
  assert.deepEqual(changeSubscription({ models: { x: { recipe: "m" } } }, "agy", false, []), { prefs: { models: { x: { recipe: "m" } }, enabledSubs: { agy: false } } });
});

test("changes made at the same moment are all kept", async () => {
  setEnv(API);
  await toggle("agy", true);
  await checkSubscriptions();
  const results = await Promise.all([
    toggle("claude", true), toggle("codex", true), toggle("agy", false),
    saveAiPrefsAction(null, form({ choice: "api:openai", recipe: "gpt-6.2-sol", recipeEffort: "high", matcher: "gpt-6-luna", matcherEffort: "default" })),
    saveAiPrefsAction(null, form({ choice: "api:anthropic", recipe: "claude-opus-5-6", recipeEffort: "max", matcher: "claude-haiku-4-5" })),
  ]);
  assert.ok(results.every((r) => r.ok), JSON.stringify(results));
  assert.deepEqual(prefs(), {
    enabledSubs: { agy: false, claude: true, codex: true }, route: "api:anthropic", mode: "api",
    models: {
      "api:openai": { recipe: "gpt-6.2-sol", recipeEffort: "high", matcher: "gpt-6-luna", matcherEffort: "default" },
      "api:anthropic": { recipe: "claude-opus-5-6", recipeEffort: "max", matcher: "claude-haiku-4-5" },
    },
  });
});

test("API models are added and removed for the household of the session, and no CLI is started or given one", async () => {
  setEnv({ ...API, AI_SUB_PROVIDERS: "claude" });
  const both = (o: Record<string, string>) => [addApiModelAction(null, form(o)), removeApiModelAction(null, form(o))];
  for (const choice of ["subscription:claude", "api:gemini", ""]) {
    for (const out of await Promise.all(both({ choice, model: "mine" }))) assert.deepEqual([out.ok, /API provider that is set up/.test(out.message)], [false, true]);
  }
  assert.match((await addApiModelAction(null, form({ choice: "api:openai" }))).message, /not a model ID/);
  assert.deepEqual([prefs(), g.revalidated], [null, []]);

  const added = await addApiModelAction(null, form({ choice: "api:openai", model: "mine", householdId: String(OTHER) }));
  assert.deepEqual(added, { ok: true, message: "mine is on the list. To use it, pick it above and save." });
  assert.deepEqual([prefs(), rows.get(OTHER)!.aiPrefs, g.revalidated], [{ customModels: { "api:openai": ["mine"] } }, null, ["/settings", "/recipes"]]);
  assert.deepEqual(WHO.map((who) => clis[who].log().length + clis[who].probes().length), [0, 0, 0]);

  assert.equal((await generateRecipesAction(null, form({ choice: "api:openai", model: "mine" }))).ok, true);
  assert.equal((await generateRecipesAction(null, form({ choice: "subscription:claude", model: "mine" }))).ok, false);
  assert.deepEqual([sent.map((b) => [b.model, "reasoning_effort" in b]), asked()], [[["mine", false]], []]);
  assert.deepEqual(await removeApiModelAction(null, form({ choice: "api:openai", model: "mine" })), { ok: true, message: "mine is off the list." });
  assert.equal((await generateRecipesAction(null, form({ choice: "api:openai", model: "mine" }))).ok, false);
  assert.equal(sent.length, 1);
});

test("models added at the same moment are all kept, and one being saved is not removed under it", async () => {
  setEnv(API);
  await checkSubscriptions();
  const add = (model: string) => addApiModelAction(null, form({ choice: "api:openai", model }));
  assert.ok((await Promise.all(["a", "b", "c", "a"].map(add))).every((r) => r.ok));
  assert.deepEqual(prefs().customModels["api:openai"].toSorted(), ["a", "b", "c"]);
  const [saved, removed] = await Promise.all([
    saveAiPrefsAction(null, form({ choice: "api:openai", recipe: "a", matcher: "gpt-6-luna" })), removeApiModelAction(null, form({ choice: "api:openai", model: "a" })),
  ]);
  assert.notEqual(saved.ok, removed.ok, "whichever came first");
  assert.equal(prefs().customModels["api:openai"].includes("a"), saved.ok);
});

// ---------------------------------------------------------------------------

const LONG_DASH = String.fromCodePoint(0x2014);
test("no long dashes and no paths of somebody's own machine in what is published", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  let files: string[];
  try {
    files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\0");
  } catch {
    return; // not a checkout
  }
  for (const file of files.filter((f) => /\.(tsx?|mjs|md|html|css|js|json|sql|yml|prisma|example)$/.test(f) && f !== "package-lock.json")) {
    let text: string;
    try { text = readFileSync(path.join(root, file), "utf8"); } catch { continue; } // deleted, not committed yet
    assert.ok(!text.includes(LONG_DASH), `${file} has a long dash`);
    assert.doesNotMatch(text, /\/(?:home|Users)\/(?!node\b|example-user\b)[a-z]+\/|\/mnt\/[a-z]/, file);
  }
});
