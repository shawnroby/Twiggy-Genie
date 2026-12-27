import { expect, test } from "vitest";
import { afterOrder, mergeLimits, readLimits } from "../src/genie/limits.ts";
import { readPeople, tooLittle } from "../src/genie/portions.ts";

test.each([
  ["Dinner for two under ₹800", 2], ["chicken biryani for two", 2], ["order lunch for 4 people", 4], ["there are three of us", 3],
  ["dinner for me and my wife", 2], ["we are 5, something spicy", 5], ["family of four", 4], ["just for me", 1], ["dinner for 2, no peanuts", 2],
  ["something for ₹300", undefined], ["for two dosas", undefined], ["for 30 minutes", undefined], ["order two dosas", undefined],
  ["add a starter", undefined], ["for 300", undefined], ["try another restaurant that has both starter and main course", undefined],
])("reads for how many people: %s", (message, people) => {
  expect(readPeople(message)).toBe(people);
});

test("the number of people stays through the chat, until the user changes it or the order is placed", () => {
  let limits = mergeLimits({}, readLimits("Dinner for two under ₹800"));
  limits = mergeLimits(limits, readLimits("add a starter"));
  limits = mergeLimits(limits, readLimits("try to order from other restaurant that has both starter and main course"));
  expect(limits).toEqual({ people: 2, max_total: 800 });
  expect(mergeLimits(limits, readLimits("actually for 3 people")).people).toBe(3);
  expect(afterOrder(limits)).toEqual({});
});

test("counts main courses, and all dishes if there is no main course", () => {
  const starter = { name: "Chilli Paneer (Large)", quantity: 1 }, noodles = { name: "Veg Hakka Noodles (Combo)", quantity: 1 };
  expect(tooLittle([starter, noodles], 2)).toBe("The cart has 1 main course for 2 people.");
  expect(tooLittle([starter, { ...noodles, quantity: 2 }], 2)).toBeUndefined();
  expect(tooLittle([starter], 2)).toBe("The cart has 1 dish for 2 people.");
  expect(tooLittle([{ ...starter, quantity: 2 }], 2)).toBeUndefined();
  expect(tooLittle([], 2)).toBeUndefined();
});
