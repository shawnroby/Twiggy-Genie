// The diet and allergen rules. Search, menus, carts and orders all use this one file.
import type { Allergen, Diet, User } from "../accounts/profile.ts";
import type { dishes } from "../db/schema.ts";

export type Dish = typeof dishes.$inferSelect;

/** What one person can eat. A dish must suit every diet listed, and contain none of the allergens. */
export type Needs = { diets: Diet[]; allergens: Allergen[] };

export type Problem = {
  code: "DISH_UNAVAILABLE" | "DIET_CONFLICT" | "ALLERGEN_CONFLICT" | "ALLERGEN_UNKNOWN";
  message: string;
  dish_id: string;
};

/** The profile always applies. A request can add to it, never take away from it. */
export function needsOf(user: User, extra: { diet?: Diet; avoid_allergens?: Allergen[] } = {}): Needs {
  return {
    diets: [...new Set([user.diet, ...(extra.diet ? [extra.diet] : [])])],
    allergens: [...new Set([...user.allergens, ...(extra.avoid_allergens ?? [])])].sort(),
  };
}

function suitsDiet(dish: Dish, diet: Diet): boolean {
  switch (diet) {
    case "jain":
      return dish.vegType === "veg" && dish.jainFriendly;
    case "veg":
      return dish.vegType === "veg";
    case "eggetarian":
      return dish.vegType === "veg" || dish.vegType === "egg";
    case "nonveg":
      return true;
  }
}

/** Every reason this person should not be served this dish. An empty list means it is suitable. */
export function dishProblems(dish: Dish, needs: Needs): Problem[] {
  const problems: Problem[] = [];
  const add = (code: Problem["code"], message: string) => problems.push({ code, message, dish_id: dish.id });

  if (!dish.isAvailable) {
    add("DISH_UNAVAILABLE", `${dish.name} is not available right now.`);
  }

  const diet = needs.diets.find((diet) => !suitsDiet(dish, diet));
  if (diet) {
    add("DIET_CONFLICT", `${dish.name} does not suit a ${diet} diet.`);
  }

  const { allergens } = dish;
  if (needs.allergens.length > 0 && allergens === null) {
    add("ALLERGEN_UNKNOWN", `The allergens in ${dish.name} are not known.`);
  }
  const present = needs.allergens.filter((allergen) => allergens?.includes(allergen));
  if (present.length > 0) {
    add("ALLERGEN_CONFLICT", `${dish.name} contains ${present.join(", ")}.`);
  }
  return problems;
}
