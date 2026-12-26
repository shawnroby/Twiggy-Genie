import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { User } from "../accounts/profile.ts";
import { dishProblems, needsOf } from "../catalogue/rules.ts";
import type { Db, Queryable } from "../db/client.ts";
import { cartItems, carts, dishes, restaurants } from "../db/schema.ts";
import { AppError } from "../errors.ts";
import { inRupees, quoteCart, refuse, restaurantProblems } from "./quote.ts";

const MAX_QUANTITY = 100;
const dishId = z.string().trim().toUpperCase().max(20);

export const addItemInput = z.strictObject({
  dish_id: dishId.describe("Such as D0001"),
  quantity: z.number().int().min(1).max(MAX_QUANTITY).default(1),
  replace_cart: z.boolean().default(false).describe(
    "Empty a cart that holds another restaurant's dishes, instead of refusing. Ask the user first",
  ),
});
export const setQuantityInput = z.strictObject({
  dish_id: dishId,
  /** 0 removes the dish. */
  quantity: z.number().int().min(0).max(MAX_QUANTITY),
});

type Cart = typeof carts.$inferSelect;

export async function findCart(db: Queryable, userId: string): Promise<Cart | undefined> {
  const [cart] = await db.select().from(carts).where(eq(carts.userId, userId));
  return cart;
}

/** Changes to one cart take turns, so none is lost. */
export async function lockCart(tx: Queryable, userId: string): Promise<Cart> {
  await tx.insert(carts).values({ userId }).onConflictDoNothing();
  const [cart] = await tx.select().from(carts).where(eq(carts.userId, userId)).for("update");
  return cart!;
}

/** Records a change, so that previews made before it stop working. */
async function touch(tx: Queryable, cartId: string, restaurantId: string | null): Promise<void> {
  await tx
    .update(carts)
    .set({ restaurantId, version: sql`${carts.version} + 1`, updatedAt: sql`now()` })
    .where(eq(carts.id, cartId));
}

export async function emptyCart(tx: Queryable, cartId: string): Promise<void> {
  await tx.delete(cartItems).where(eq(cartItems.cartId, cartId));
  await touch(tx, cartId, null);
}

/** Refuses a dish this user should not be served, even when its id is sent directly. */
async function findOrderableDish(db: Db, user: User, id: string) {
  const [row] = await db
    .select({ dish: dishes, restaurant: restaurants })
    .from(dishes)
    .innerJoin(restaurants, eq(restaurants.id, dishes.restaurantId))
    .where(eq(dishes.id, id));
  if (!row) throw new AppError(404, "DISH_NOT_FOUND", `There is no dish ${id}.`);
  const problems = [...restaurantProblems(row.restaurant, user), ...dishProblems(row.dish, needsOf(user))];
  if (problems.length > 0) refuse(problems);
  return row;
}

export async function addItem(db: Db, user: User, input: z.output<typeof addItemInput>) {
  return putItem(db, user, input.dish_id, (current) => current + input.quantity, input.replace_cart);
}

/** Safe to repeat: the result is the same however often it is sent. */
export async function setQuantity(db: Db, user: User, input: z.output<typeof setQuantityInput>) {
  if (input.quantity === 0) return removeItem(db, user, input.dish_id);
  return putItem(db, user, input.dish_id, () => input.quantity, false);
}

async function putItem(
  db: Db,
  user: User,
  id: string,
  newQuantity: (current: number) => number,
  replaceCart: boolean,
) {
  const { dish, restaurant } = await findOrderableDish(db, user, id);
  return db.transaction(async (tx) => {
    const cart = await lockCart(tx, user.id);

    if (cart.restaurantId !== null && cart.restaurantId !== restaurant.id) {
      if (!replaceCart) {
        throw new AppError(
          409,
          "DIFFERENT_RESTAURANT",
          `The cart holds dishes from another restaurant (${cart.restaurantId}). An order comes from one restaurant. ` +
            "Remove them first, or send replace_cart: true to start again.",
          { cart_restaurant_id: cart.restaurantId, dish_restaurant_id: restaurant.id },
        );
      }
      await tx.delete(cartItems).where(eq(cartItems.cartId, cart.id));
    }
    // Before the item, because an item must match its cart's restaurant.
    await touch(tx, cart.id, restaurant.id);

    const [existing] = await tx
      .select({ quantity: cartItems.quantity })
      .from(cartItems)
      .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.dishId, dish.id)));
    const quantity = newQuantity(existing?.quantity ?? 0);
    if (quantity > MAX_QUANTITY) {
      throw new AppError(400, "QUANTITY_LIMIT", `A cart can hold at most ${MAX_QUANTITY} of one dish.`, {
        max_quantity: MAX_QUANTITY,
      });
    }
    await tx
      .insert(cartItems)
      .values({ cartId: cart.id, dishId: dish.id, restaurantId: restaurant.id, quantity })
      .onConflictDoUpdate({ target: [cartItems.cartId, cartItems.dishId], set: { quantity } });
    return showCart(tx, user, cart.id);
  });
}

/** Always allowed, even for a dish that no longer suits the user. */
export async function removeItem(db: Db, user: User, id: string) {
  return db.transaction(async (tx) => {
    const cart = await lockCart(tx, user.id);
    const removed = await tx
      .delete(cartItems)
      .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.dishId, id)))
      .returning();
    if (removed.length > 0) {
      const [left] = await tx.select().from(cartItems).where(eq(cartItems.cartId, cart.id)).limit(1);
      await touch(tx, cart.id, left ? cart.restaurantId : null);
    }
    return showCart(tx, user, cart.id);
  });
}

/** The cart at today's prices, with everything that would stop it from being ordered. */
export async function showCart(db: Queryable, user: User, cartId: string | undefined) {
  const quote = cartId === undefined ? undefined : await quoteCart(db, user, cartId);
  if (!quote) return { restaurant: null, items: [], total: 0, eta_minutes: null, problems: [] };
  const delivers = quote.restaurant.city === user.city;
  return {
    restaurant: { id: quote.restaurant.id, name: quote.restaurant.name, is_open: quote.restaurant.isOpen },
    items: quote.lines.map(({ dish, quantity, problems }) => ({
      dish_id: dish.id,
      name: dish.name,
      quantity,
      unit_price: inRupees(dish.pricePaise),
      line_total: inRupees(dish.pricePaise * quantity),
      suitable: problems.length === 0,
    })),
    total: inRupees(quote.totalPaise),
    eta_minutes: delivers ? quote.etaMinutes : null,
    problems: quote.problems,
  };
}

export async function viewCart(db: Db, user: User) {
  return showCart(db, user, (await findCart(db, user.id))?.id);
}
