// The AI card in Stores & settings, drawn to HTML: every provider is there
// whatever state it is in, and only what can be used can be picked. The CLIs
// are stand-ins, and no key may ever show up.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BASE_ENV, cliStub, makeTempDir, removeTempDir } from "../../lib/test-cli-stubs.mjs";
import { FAKE_TENANT, loadComponents, stubModules } from "../../lib/test-stubs.mjs";

loadComponents();
stubModules({
  "@/lib/tenant": FAKE_TENANT,
  "@prisma/client": "export const Prisma = {}",
  "../actions": "export const refreshSubscriptionsAction = () => {}, saveAiPrefsAction = () => {}, setSubscriptionAction = () => {}, generateRecipesAction = () => {}",
});
const { checkSubscriptions } = await import("../../lib/ai.ts");
const { aiForHousehold, changeSubscription } = await import("../../lib/ai-prefs.ts");
// By name: the type check knows no .tsx in an import.
const [settings, recipes] = ["./AiSection.tsx", "../recipes/GenerateButton.tsx"];
const { AiSection } = await import(settings);
const { GenerateButton } = await import(recipes);

const saved = { ...process.env };
const realError = console.error;
const SUBS = ["agy", "claude", "codex"] as const;
const KEYS = { ANTHROPIC_API_KEY: "secret-a", OPENAI_API_KEY: "secret-o", GEMINI_API_KEY: "secret-g", AI_API_KEY: "secret-c" };
let dir: string, claude: ReturnType<typeof cliStub>;

/** Only the Claude CLI is there, and signed in. */
const setEnv = (env: Record<string, string> = {}) => {
  process.env = { NODE_ENV: "test", ...BASE_ENV, HOME: dir, CODEX_HOME: dir, DATA_DIR: dir, AGY_BIN: "/nowhere/agy", CLAUDE_BIN: claude.bin, CODEX_BIN: "/nowhere/codex", ...env };
};
beforeEach(() => {
  dir = makeTempDir("card");
  mkdirSync(path.join(dir, "bin"));
  claude = cliStub(path.join(dir, "bin"), "claude", {});
  console.error = (...args) => assert.fail(args.join(" ")); // React says there what is wrong with the markup
});
afterEach(() => {
  process.env = { ...saved };
  console.error = realError;
  removeTempDir(dir);
});

const plain = (html: string) => html.replace(/<[^>]+>/g, " ").replaceAll("&amp;", "&").replaceAll("&#x27;", "'").replace(/\s+/g, " ").trim();
/** What the page shows with this .env and these preferences. */
async function card(env: Record<string, string>, prefs: unknown = null) {
  setEnv(env);
  const html = renderToStaticMarkup(await AiSection({ aiPrefs: prefs }));
  assert.doesNotMatch(html, /secret-|127\.0\.0\.1/, "no key and no address");
  const [, apiList] = html.match(/<ul[\s\S]*?<\/ul>/g)!; // after the one of the CLIs
  const select = html.match(/<select name="choice"[\s\S]*?<\/select>/)![0];
  return {
    html,
    text: plain(html),
    apis: [...apiList.matchAll(/<li[\s\S]*?<\/li>/g)].map(([li]) => plain(li)),
    groups: [...select.matchAll(/<optgroup label="([^"]+)">([\s\S]*?)<\/optgroup>/g)].map(([, label, inner]) => [
      label, [...inner.matchAll(/<option([^>]*)>([^<]*)/g)].map(([, attrs, name]) => (attrs.includes("disabled") ? `- ${name}` : name)),
    ]),
    picked: select.match(/value="([^"]*)"[^>]*selected/)?.[1],
    canSave: !/<button disabled="" class="btn btn-secondary">Save/.test(html),
  };
}
const SUB_GROUP = (claudeOption: string) => ["Subscription", ["- Antigravity CLI (not connected)", claudeOption, "- Codex CLI (not connected)"]];
const UNSET = [
  "Anthropic API Not set Set ANTHROPIC_API_KEY in .env", "OpenAI API Not set Set OPENAI_API_KEY in .env", "Gemini API Not set Set GEMINI_API_KEY in .env",
  "OpenAI-compatible / local server Not set Set AI_BASE_URL and AI_MODEL in .env",
];

test("with nothing set up, everything is listed, noted, and nothing can be picked", async () => {
  const c = await card({});
  assert.deepEqual(c.apis, UNSET);
  assert.deepEqual(c.groups, [
    SUB_GROUP("- Claude CLI (off)"),
    ["API key or own server", ["- Anthropic API (not set in .env)", "- OpenAI API (not set in .env)", "- Gemini API (not set in .env)", "- OpenAI-compatible / local server (not set in .env)"]],
  ]);
  assert.deepEqual([c.picked, c.canSave], ["", false]);
  assert.match(c.text, /^AI provider Off \(optional\) .*Connected subscription CLIs .*API keys & local servers .*Active provider/);
});

test("what is set up is configured and can be picked, and the rest stays in its place", async () => {
  const all = { ...KEYS, AI_BASE_URL: "http://127.0.0.1:11434/v1", COMPATIBLE_MODELS: "llama3.1", AI_API_PROVIDERS: "gemini,openai-compatible,openai,anthropic" };
  const c = await card(all, { enabledSubs: { claude: true } });
  assert.deepEqual(c.apis, ["Anthropic API Configured", "OpenAI API Configured", "Gemini API Configured", "OpenAI-compatible / local server Configured"]);
  assert.deepEqual(c.groups, [SUB_GROUP("Claude CLI"), ["API key or own server", ["Anthropic API", "OpenAI API", "Gemini API", "OpenAI-compatible / local server"]]]);
  assert.deepEqual([c.picked, c.canSave], ["api:gemini", true]);

  const one = await card({ OPENAI_API_KEY: "secret-o" });
  assert.deepEqual(one.apis, [UNSET[0], "OpenAI API Configured", UNSET[2], UNSET[3]]);
  assert.equal(one.picked, "api:openai");
});

test("a key that the settings leave out is excluded, and says by which one", async () => {
  const left = (name: string, by: string, provider: string) => `Excluded ${name} is set, but ${by} in .env leaves it out. Add ${provider} to AI_API_PROVIDERS to offer it.`;
  for (const [env, by] of [
    [{ AI_PROVIDER: "claude" }, "AI_PROVIDER"], [{ AI_MODE: "subscription", AI_SUB_PROVIDER: "claude" }, "AI_MODE"], [{ AI_MODE: "subscription" }, "AI_MODE"],
  ] as [Record<string, string>, string][]) {
    const c = await card({ ...KEYS, AI_BASE_URL: "http://127.0.0.1:11434/v1", ...env });
    assert.deepEqual(c.apis, [
      `Anthropic API ${left("ANTHROPIC_API_KEY", by, "anthropic")}`, `OpenAI API ${left("OPENAI_API_KEY", by, "openai")}`,
      `Gemini API ${left("GEMINI_API_KEY", by, "gemini")}`, `OpenAI-compatible / local server ${left("AI_BASE_URL", by, "openai-compatible")}`,
    ]);
    assert.deepEqual(c.groups[1][1], ["Anthropic API", "OpenAI API", "Gemini API", "OpenAI-compatible / local server"].map((name) => `- ${name} (excluded by .env)`));
    assert.equal(c.picked, by === "AI_MODE" && !("AI_SUB_PROVIDER" in env) ? "" : "subscription:claude");
  }
  const { apis } = await card({ ...KEYS, AI_API_PROVIDERS: "openai" });
  assert.deepEqual(apis.slice(0, 2), [`Anthropic API ${left("ANTHROPIC_API_KEY", "AI_API_PROVIDERS", "anthropic")}`, "OpenAI API Configured"]);
  // Named, and still not on offer while there is no subscription to start with.
  const named = { ...KEYS, AI_MODE: "subscription", AI_API_PROVIDERS: "openai" };
  assert.equal((await card(named)).apis[1], "OpenAI API Excluded AI_MODE in .env is subscription. Turn on a subscription CLI first.");
  assert.equal((await card(named, { enabledSubs: { claude: true } })).apis[1], "OpenAI API Configured");
});

test("settings that do not add up leave every provider in sight and none to pick", async () => {
  const c = await card({ ANTHROPIC_API_KEY: "secret-a", OPENAI_API_KEY: "secret-o" }, { enabledSubs: { claude: true } });
  assert.match(c.text, /^AI provider Needs a fix Multiple AI providers are configured/);
  assert.deepEqual(c.apis.slice(1, 3), ["OpenAI API Needs a fix Not used until the problem above is fixed in .env.", UNSET[2]]);
  assert.deepEqual(c.groups[0], SUB_GROUP("- Claude CLI (needs a fix in .env)"));
  assert.equal(c.groups[1][1][1], "- OpenAI API (needs a fix in .env)");
  assert.equal(c.canSave, false);
});

test("a saved provider that is gone is not replaced, and its switch still turns off", async () => {
  const prefs = { route: "subscription:claude", mode: "subscription", enabledSubs: { claude: true } };
  setEnv();
  claude.play({ auth: { loggedIn: false } });
  await checkSubscriptions(["claude"], true);
  const c = await card({ OPENAI_API_KEY: "secret-o" }, prefs);
  assert.match(c.text, /^AI provider Pick a provider This household's AI is set to Claude CLI, which is not connected/);
  assert.deepEqual(c.groups[0], SUB_GROUP("- Claude CLI (not connected)"));
  assert.deepEqual([c.picked, c.canSave], ["", false], "the key that is there is not picked for anybody");
  const switches = [...c.html.matchAll(/<button role="switch"[^>]*>/g)].map(([b]) => [b.match(/aria-label="Use ([^"]*)"/)![1], b.includes('aria-checked="true"'), b.includes('disabled=""')]);
  assert.deepEqual(switches, [["Antigravity CLI", false, true], ["Claude CLI", true, false], ["Codex CLI", false, true]]);
  const out = changeSubscription(prefs, "claude", false, []);
  assert.ok("prefs" in out);
  assert.equal(out.prefs.enabledSubs?.claude, false);
});

test("recipes offer only what can be used", async () => {
  setEnv({ ...KEYS, AI_API_PROVIDERS: "openai", AI_SUB_PROVIDERS: SUBS.join() });
  const ai = await aiForHousehold(null);
  const html = renderToStaticMarkup(createElement(GenerateButton, { ai: ai.state === "unavailable" ? { ...ai.choices[0], choices: ai.choices } : ai }));
  const names = [...html.match(/<select name="choice"[\s\S]*?<\/select>/)![0].matchAll(/<option([^>]*)>([^<]*)/g)].map(([, attrs, name]) => [name, attrs.includes("disabled")]);
  assert.deepEqual(names, [["Claude CLI", false], ["OpenAI API", false]]);
});
