import { asc, eq, getTableColumns } from "drizzle-orm";
import { z } from "zod";
import { allergen, deliveryPoint, diet, rupees, type User } from "../accounts/profile.ts";
import type { Db } from "../db/client.ts";
import { dishes, restaurants } from "../db/schema.ts";
import { AppError } from "../errors.ts";
import { travelMinutes } from "../geo.ts";
import { dishProblems, needsOf, type Dish } from "./rules.ts";

type Restaurant = typeof restaurants.$inferSelect;

const spice = z.number().int().min(0).max(5);

/** Unknown fields are refused, so a misspelt limit is never silently ignored. */
export const searchInput = z.strictObject({
  q: z.string().trim().max(100).optional().describe("Words in a dish name, such as \"paneer biryani\", or a restaurant name"),
  cuisine: z.string().trim().min(1).max(50).optional().describe(
    "Biryani, Chinese, Desserts, Healthy, North Indian, Seafood, South Indian or Street Food. Not every city has all of them",
  ),
  diet: diet.optional().describe("Only for a diet stricter than the profile's: jain, veg, eggetarian or nonveg"),
  avoid_allergens: z.array(allergen).max(50).optional().describe("Allergens to avoid besides those in the profile"),
  max_price: rupees.optional().describe("Highest price of one dish, in rupees. Replaces the default budget"),
  min_rating: z.number().min(0).max(5).optional().describe("Lowest restaurant rating"),
  max_eta: z.number().positive().optional().describe("Longest delivery time, in minutes"),
  min_spice: spice.optional().describe("Lowest spice level, 0 to 5. Use 3 for \"spicy\""),
  max_spice: spice.optional().describe("Highest spice level, 0 to 5. Use 1 for \"mild\""),
  include_closed: z.boolean().default(false).describe("Also show closed restaurants, which cannot take orders"),
  sort: z.enum(["eta", "rating", "price"]).default("eta").describe("Fastest, best rated or cheapest first"),
  limit: z.number().int().min(1).max(50).default(10).describe("Most restaurants to return"),
  dishes_per_restaurant: z.number().int().min(1).max(25).default(5).describe("Most dishes to return for each restaurant"),
});
type Search = z.output<typeof searchInput>;

// What the API shows --------------------------------------------------------

function showRestaurant(restaurant: Restaurant) {
  return {
    id: restaurant.id,
    name: restaurant.name,
    city: restaurant.city,
    cuisine: restaurant.cuisine,
    rating: restaurant.rating,
    price_band: restaurant.priceBand,
    is_open: restaurant.isOpen,
    hours: `${restaurant.opensAt.slice(0, 5)}-${restaurant.closesAt.slice(0, 5)}`,
  };
}

function showDish(dish: Dish, travel: number | null) {
  return {
    id: dish.id,
    name: dish.name,
    price: dish.pricePaise / 100,
    veg_type: dish.vegType,
    jain_friendly: dish.jainFriendly,
    spice_level: dish.spiceLevel,
    allergens: dish.allergens,
    rating: dish.rating,
    prep_minutes: dish.prepMinutes,
    eta_minutes: travel === null ? null : dish.prepMinutes + travel,
  };
}

// Text ----------------------------------------------------------------------

/** Lower-case words, without a plural "s", so "Biryanis" finds "Biryani". */
function words(text: string): string[] {
  const found = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return found.map((word) => (word.length > 3 ? word.replace(/s$/, "") : word));
}

/** True when every wanted word starts a word in the text. */
function hasWords(text: string, wanted: string[]): boolean {
  const present = words(text);
  return wanted.every((word) => present.some((other) => other.startsWith(word)));
}

type Row = { restaurant: Restaurant; dish: Dish };

/**
 * Text is matched with dish names and cuisines first. Only if no dish fits is it read as a restaurant name,
 * because "dosa" should find dosas, not everything sold by "Dosa Junction".
 * Descriptions are never searched: they are untrusted.
 */
function textFilter(rows: Row[], q: string | undefined): (row: Row) => boolean {
  const wanted = words(q ?? "");
  if (wanted.length === 0) return () => true;
  const byDish = ({ restaurant, dish }: Row) => hasWords(`${dish.name} ${restaurant.cuisine}`, wanted);
  return rows.some(byDish) ? byDish : ({ restaurant }) => hasWords(restaurant.name, wanted);
}

function resolveCuisine(rows: Row[], input: string | undefined, city: string): string | undefined {
  if (input === undefined) return undefined;
  const cuisines = [...new Set(rows.map((row) => row.restaurant.cuisine))].sort();
  const key = (name: string) => words(name).join(" ");
  const match = cuisines.find((cuisine) => key(cuisine) === key(input));
  if (match) return match;
  throw new AppError(400, "UNKNOWN_CUISINE", `No ${city} restaurant serves "${input}". Cuisines: ${cuisines.join(", ")}`, {
    cuisines,
  });
}

// Search --------------------------------------------------------------------

/** Finds dishes this user can be served, grouped by restaurant. Only the user's own city is searched. */
export async function search(db: Db, user: User, input: Search) {
  if (input.min_spice !== undefined && input.max_spice !== undefined && input.min_spice > input.max_spice) {
    throw new AppError(400, "INVALID_INPUT", "min_spice is higher than max_spice.");
  }

  // A city has a few hundred dishes, so they are filtered here. That keeps one copy of the safety rules.
  const [to, cityRestaurants, cityDishes] = await Promise.all([
    deliveryPoint(db, user),
    db.select().from(restaurants).where(eq(restaurants.city, user.city)),
    db
      .select(getTableColumns(dishes))
      .from(dishes)
      .innerJoin(restaurants, eq(restaurants.id, dishes.restaurantId))
      .where(eq(restaurants.city, user.city))
      .orderBy(asc(dishes.id)),
  ]);
  const byId = new Map(cityRestaurants.map((restaurant) => [restaurant.id, restaurant]));
  const rows = cityDishes.map((dish): Row => ({ restaurant: byId.get(dish.restaurantId)!, dish }));

  const needs = needsOf(user, input);
  const cuisine = resolveCuisine(rows, input.cuisine, user.city);
  const matchesText = textFilter(rows, input.q);
  // The default budget covers a whole order, so a dish above it could not be ordered. A stated price replaces it.
  const maxPricePaise = input.max_price === undefined ? user.defaultBudgetPaise : Math.round(input.max_price * 100);

  const travel = new Map(cityRestaurants.map((restaurant) => [restaurant.id, travelMinutes(restaurant, to)]));

  /** The limits this dish fails. */
  function failures({ restaurant, dish }: Row): string[] {
    const problems = dishProblems(dish, needs).map((problem) => problem.code);
    const eta = dish.prepMinutes + travel.get(restaurant.id)!;
    const failed: Record<string, boolean> = {
      q: !matchesText({ restaurant, dish }),
      cuisine: cuisine !== undefined && restaurant.cuisine !== cuisine,
      closed: !restaurant.isOpen && !input.include_closed,
      unavailable: problems.includes("DISH_UNAVAILABLE"),
      diet: problems.includes("DIET_CONFLICT"),
      allergens: problems.includes("ALLERGEN_CONFLICT") || problems.includes("ALLERGEN_UNKNOWN"),
      max_price: maxPricePaise !== null && dish.pricePaise > maxPricePaise,
      min_rating: input.min_rating !== undefined && restaurant.rating < input.min_rating,
      max_eta: input.max_eta !== undefined && eta > input.max_eta,
      min_spice: input.min_spice !== undefined && dish.spiceLevel < input.min_spice,
      max_spice: input.max_spice !== undefined && dish.spiceLevel > input.max_spice,
    };
    return Object.keys(failed).filter((limit) => failed[limit]);
  }

  const ruledOut = new Map<string, { limit: string; dishes: number; only_this_limit: number }>();
  const matches = new Map<string, { restaurant: Restaurant; dishes: Dish[] }>();
  for (const row of rows) {
    const failed = failures(row);
    for (const limit of failed) {
      const count = ruledOut.get(limit) ?? { limit, dishes: 0, only_this_limit: 0 };
      count.dishes += 1;
      if (failed.length === 1) count.only_this_limit += 1;
      ruledOut.set(limit, count);
    }
    if (failed.length > 0) continue;
    const match = matches.get(row.restaurant.id) ?? { restaurant: row.restaurant, dishes: [] };
    match.dishes.push(row.dish);
    matches.set(row.restaurant.id, match);
  }

  // Smaller comes first. Equal dishes and restaurants keep their id order.
  const dishOrder = {
    eta: (dish: Dish) => dish.prepMinutes,
    rating: (dish: Dish) => -dish.rating,
    price: (dish: Dish) => dish.pricePaise,
  }[input.sort];
  const found = [...matches.values()]
    .map(({ restaurant, dishes }) => {
      dishes.sort((a, b) => dishOrder(a) - dishOrder(b));
      const best = dishes[0]!;
      const minutes = travel.get(restaurant.id)!;
      const order = { eta: best.prepMinutes + minutes, rating: -restaurant.rating, price: best.pricePaise }[input.sort];
      return { restaurant, dishes, minutes, order };
    })
    .sort((a, b) => a.order - b.order || a.restaurant.id.localeCompare(b.restaurant.id));

  return {
    /** The limits that were used, including those from the profile. */
    applied: {
      city: user.city,
      diets: needs.diets,
      avoid_allergens: needs.allergens,
      max_price: maxPricePaise === null ? null : maxPricePaise / 100,
      delivery_from_city_centre: to.source === "city_centre",
    },
    total_restaurants: found.length,
    restaurants: found.slice(0, input.limit).map(({ restaurant, dishes, minutes }) => ({
      ...showRestaurant(restaurant),
      travel_minutes: minutes,
      matching_dishes: dishes.length,
      dishes: dishes.slice(0, input.dishes_per_restaurant).map((dish) => showDish(dish, minutes)),
    })),
    /** Only when nothing matched: how many dishes each limit removed, and how many it alone removed. */
    ...(found.length === 0 ? { ruled_out: [...ruledOut.values()].sort((a, b) => b.dishes - a.dishes) } : {}),
  };
}

// Menu ----------------------------------------------------------------------

/** The whole menu. Unsuitable dishes stay in it, marked with the reasons. */
export async function menu(db: Db, user: User, restaurantId: string) {
  const id = restaurantId.trim().toUpperCase();
  const [[restaurant], items, to] = await Promise.all([
    db.select().from(restaurants).where(eq(restaurants.id, id)),
    db.select().from(dishes).where(eq(dishes.restaurantId, id)).orderBy(asc(dishes.id)),
    deliveryPoint(db, user),
  ]);
  if (!restaurant) throw new AppError(404, "RESTAURANT_NOT_FOUND", `There is no restaurant ${restaurantId}.`);

  const needs = needsOf(user);
  const deliversToYou = restaurant.city === user.city;
  const travel = deliversToYou ? travelMinutes(restaurant, to) : null;
  return {
    restaurant: {
      ...showRestaurant(restaurant),
      description: restaurant.description,
      delivers_to_you: deliversToYou,
      travel_minutes: travel,
    },
    dishes: items.map((dish) => {
      const problems = dishProblems(dish, needs);
      return { ...showDish(dish, travel), suitable: problems.length === 0, problems };
    }),
  };
}
