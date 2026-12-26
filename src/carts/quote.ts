// Prices a cart and checks it against every rule. The cart view, the preview and placement all use this.
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import { allergen, deliveryPoint, diet, rupees, type User } from "../accounts/profile.ts";
import { dishProblems, needsOf, type Dish, type Problem } from "../catalogue/rules.ts";
import type { Queryable } from "../db/client.ts";
import { cartItems, dishes, restaurants } from "../db/schema.ts";
import { AppError } from "../errors.ts";
import { travelMinutes } from "../geo.ts";

export type Restaurant = typeof restaurants.$inferSelect;

/** Limits stated for one order. They add to the profile, except that `max_total` replaces the default budget. */
export const limitsInput = z.strictObject({
  max_total: rupees.optional().describe("Highest order total the user stated, in rupees. Replaces the default budget"),
  max_eta: z.number().positive().optional().describe("Longest delivery time the user stated, in minutes"),
  diet: diet.optional().describe("Only for a diet stricter than the profile's: jain, veg, eggetarian or nonveg"),
  avoid_allergens: z.array(allergen).max(50).optional().describe("Allergens to avoid besides those in the profile"),
});
export type Limits = z.output<typeof limitsInput>;

export type OrderProblem =
  | Problem
  | { code: "RESTAURANT_CLOSED" | "OUTSIDE_DELIVERY_AREA" | "OVER_BUDGET" | "TOO_SLOW"; message: string; dish_id?: undefined };

export const inRupees = (paise: number) => paise / 100;

export function restaurantProblems(restaurant: Restaurant, user: User): OrderProblem[] {
  const problems: OrderProblem[] = [];
  if (!restaurant.isOpen) {
    problems.push({ code: "RESTAURANT_CLOSED", message: `${restaurant.name} is closed and cannot take orders.` });
  }
  if (restaurant.city !== user.city) {
    problems.push({
      code: "OUTSIDE_DELIVERY_AREA",
      message: `${restaurant.name} is in ${restaurant.city} and does not deliver to ${user.city}.`,
    });
  }
  return problems;
}

/** Refuses with the first problem's code, and lists every problem in the details. */
export function refuse(problems: OrderProblem[], details: Record<string, unknown> = {}): never {
  throw new AppError(409, problems[0]!.code, problems.map((problem) => problem.message).join(" "), {
    ...details,
    problems,
  });
}

/** Returns undefined for an empty cart. */
export async function quoteCart(db: Queryable, user: User, cartId: string, limits: Limits = {}) {
  const rows = await db
    .select({ quantity: cartItems.quantity, dish: dishes, restaurant: restaurants })
    .from(cartItems)
    .innerJoin(dishes, eq(dishes.id, cartItems.dishId))
    .innerJoin(restaurants, eq(restaurants.id, cartItems.restaurantId))
    .where(eq(cartItems.cartId, cartId))
    .orderBy(asc(cartItems.dishId));
  if (!rows[0]) return undefined;

  const { restaurant } = rows[0];
  const needs = needsOf(user, limits);
  const lines = rows.map(({ dish, quantity }): { dish: Dish; quantity: number; problems: Problem[] } => ({
    dish,
    quantity,
    problems: dishProblems(dish, needs),
  }));

  const to = await deliveryPoint(db, user);
  const totalPaise = lines.reduce((sum, { dish, quantity }) => sum + dish.pricePaise * quantity, 0);
  // Dishes are cooked side by side, so the slowest one decides.
  const prepMinutes = Math.max(...lines.map(({ dish }) => dish.prepMinutes));
  const etaMinutes = prepMinutes + travelMinutes(restaurant, to);

  const problems: OrderProblem[] = [
    ...restaurantProblems(restaurant, user),
    ...lines.flatMap((line) => line.problems),
  ];
  const maxTotalPaise = limits.max_total === undefined ? user.defaultBudgetPaise : Math.round(limits.max_total * 100);
  if (maxTotalPaise !== null && totalPaise > maxTotalPaise) {
    const kind = limits.max_total === undefined ? "default budget" : "limit";
    problems.push({
      code: "OVER_BUDGET",
      message: `The total of ₹${inRupees(totalPaise)} is over the ${kind} of ₹${inRupees(maxTotalPaise)}.`,
    });
  }
  if (limits.max_eta !== undefined && etaMinutes > limits.max_eta) {
    problems.push({
      code: "TOO_SLOW",
      message: `Delivery takes about ${etaMinutes} minutes, over the limit of ${limits.max_eta}.`,
    });
  }

  return { restaurant, lines, totalPaise, maxTotalPaise, prepMinutes, etaMinutes, to, problems };
}
