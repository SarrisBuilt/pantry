import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRecipePrompt, describeHousehold, readMealProfile, verdictLabels } from "./meal-profile.ts";

const items = [{ name: "Rice", onHand: 2, category: "Grains" }, { name: "Eggs", onHand: 12, category: null }];

test("defaults, and nonsense in a stored profile, resolve to a usable one", () => {
  for (const json of [null, undefined, "x", {}, { adults: "3", kids: -1, servings: 0.5, likes: 7 }]) {
    const p = readMealProfile(json);
    assert.deepEqual([p.adults, p.kids, p.servings, p.likes], [2, 0, 4, ""]);
  }
  assert.equal(describeHousehold(readMealProfile({ adults: 1, kids: 1 })), "1 adult and 1 kid");
  assert.equal(describeHousehold(readMealProfile({})), "2 adults");
});

test("without kids nothing in the prompt mentions them", () => {
  const past = [{ title: "Soup", favorite: true, verdict: "REJECTED" as const }];
  const { system, user } = buildRecipePrompt(readMealProfile({ kidAges: "4", dietaryNotes: "vegetarian" }), items, past);
  assert.equal(/kid|family|child/i.test(system + user), false);
  assert.match(system, /dinners for 2 adults\..*Every recipe serves 4\./s);
  assert.match(user, /- Rice \(2 on hand, Grains\)\n- Eggs \(12 on hand\)/);
  assert.match(user, /Dietary rules: vegetarian/);
  assert.match(user, /"Soup": saved as a favorite, they did not want it again/);
});

test("with kids it is one shared family meal at the size asked for", () => {
  const { system, user } = buildRecipePrompt(readMealProfile({ adults: 2, kids: 3, servings: 6, kidAges: "4 and 7", allergies: "peanuts" }), items, []);
  assert.match(system, /family dinners for 2 adults and 3 kids: one shared meal/);
  assert.match(system, /Every recipe serves 6\./);
  assert.match(user, /Kid ages: 4 and 7\nAllergies \(hard exclusions\): peanuts/);
  assert.equal(/feedback/.test(user), false);
});

test("verdict labels", () => {
  assert.equal(verdictLabels(0).LIKED, "Liked it");
  assert.equal(verdictLabels(2).LIKED, "Kids liked it");
});
