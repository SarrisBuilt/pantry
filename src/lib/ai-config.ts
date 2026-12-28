import Anthropic from "@anthropic-ai/sdk";

// Bring-your-own-key Anthropic access. Everything except recipes and
// cross-store matching works without a key. This is the only file that reads
// the key or the model names.

const apiKey = () => process.env.ANTHROPIC_API_KEY?.trim() ?? "";

export function isAiConfigured(): boolean {
  return apiKey() !== "";
}

export function getAnthropicClient(): Anthropic {
  if (!isAiConfigured()) throw new Error("Set ANTHROPIC_API_KEY in .env to use AI features.");
  return new Anthropic({ apiKey: apiKey() });
}

/** Writes recipes. */
export function getRecipeModel(): string {
  return process.env.RECIPE_MODEL?.trim() || "claude-sonnet-4-6";
}

/** Names products and picks the closest match in search results. */
export function getMatcherModel(): string {
  return process.env.MATCHER_MODEL?.trim() || "claude-haiku-4-5";
}
