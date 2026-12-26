import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { User } from "../accounts/profile.ts";
import { emptyCart, findCart, lockCart } from "../carts/carts.ts";
import { inRupees, limitsInput, quoteCart, refuse, type Limits } from "../carts/quote.ts";
import type { Db, Queryable } from "../db/client.ts";
import {
  ORDER_STATUSES, orderEvents, orderItems, orderPreviews, orders, restaurants, users, type OrderLine,
} from "../db/schema.ts";
import { AppError } from "../errors.ts";
import { advanceDueOrders, cancelOrder, canCancel, schedule, type Order } from "./lifecycle.ts";

const PREVIEW_LIFETIME = 10 * 60 * 1000;
/** Above ₹2,000, placing needs a second yes. */
const LARGE_ORDER_PAISE = 200_000;

export const previewInput = limitsInput;
export const placeInput = z.strictObject({
  confirmation_id: z.uuid().describe("The confirmation_id from preview_order"),
  confirm_large_order: z.boolean().default(false).describe(
    "Only for a total above ₹2,000: true once the user has confirmed that amount a second time",
  ),
});

type Quote = NonNullable<Awaited<ReturnType<typeof quoteCart>>>;

const linesOf = (quote: Quote): OrderLine[] =>
  quote.lines.map(({ dish, quantity }) => ({
    dish_id: dish.id,
    name: dish.name,
    unit_price_paise: dish.pricePaise,
    quantity,
  }));

const showLines = (lines: OrderLine[]) =>
  lines.map((line) => ({
    dish_id: line.dish_id,
    name: line.name,
    quantity: line.quantity,
    unit_price: inRupees(line.unit_price_paise),
    line_total: inRupees(line.unit_price_paise * line.quantity),
  }));

// Preview -------------------------------------------------------------------

/** Checks everything and stores exactly what was shown. Its id is the confirmation id that placing needs. */
export async function previewOrder(db: Db, user: User, limits: Limits) {
  const cart = await findCart(db, user.id);
  const quote = cart && (await quoteCart(db, user, cart.id, limits));
  if (!quote) throw new AppError(409, "CART_EMPTY", "The cart is empty. Add a dish first.");
  if (quote.problems.length > 0) {
    refuse(quote.problems, { total: inRupees(quote.totalPaise), eta_minutes: quote.etaMinutes });
  }

  const items = linesOf(quote);
  const [preview] = await db
    .insert(orderPreviews)
    .values({
      userId: user.id,
      cartId: cart.id,
      cartVersion: cart.version,
      restaurantId: quote.restaurant.id,
      items,
      limits,
      totalPaise: quote.totalPaise,
      etaMinutes: quote.etaMinutes,
      deliveryAddress: user.address,
      deliveryLat: quote.to.lat,
      deliveryLng: quote.to.lng,
      expiresAt: new Date(Date.now() + PREVIEW_LIFETIME),
    })
    .returning();

  return {
    confirmation_id: preview!.id,
    expires_at: preview!.expiresAt.toISOString(),
    restaurant: { id: quote.restaurant.id, name: quote.restaurant.name },
    items: showLines(items),
    total: inRupees(quote.totalPaise),
    eta_minutes: quote.etaMinutes,
    delivery: { address: user.address, city: user.city, to_city_centre: quote.to.source === "city_centre" },
    limits: {
      max_total: quote.maxTotalPaise === null ? null : inRupees(quote.maxTotalPaise),
      max_eta: limits.max_eta ?? null,
    },
    needs_second_confirmation: quote.totalPaise > LARGE_ORDER_PAISE,
    payment: "simulated" as const,
  };
}

// Placement -----------------------------------------------------------------

const outdated = (code: string, what: string) =>
  new AppError(409, code, `${what} since the preview. Make a new preview and confirm it again.`);

/**
 * Places the previewed order. Every check runs again, because anything may have changed since.
 * Sending the same confirmation id again returns the same order, so a retry never orders twice.
 */
export async function placeOrder(db: Db, user: User, input: z.output<typeof placeInput>, speed: number) {
  return db.transaction(async (tx) => {
    // The lock makes two placements with one confirmation id take turns.
    const [preview] = await tx
      .select()
      .from(orderPreviews)
      .where(and(eq(orderPreviews.id, input.confirmation_id), eq(orderPreviews.userId, user.id)))
      .for("update");
    if (!preview) throw new AppError(404, "PREVIEW_NOT_FOUND", "There is no such confirmation id.");

    const [existing] = await tx.select().from(orders).where(eq(orders.previewId, preview.id));
    const expired = preview.expiresAt.getTime() <= Date.now();
    if (existing && expired) {
      // Not "make a new preview", which could lead to a second order.
      throw new AppError(409, "PREVIEW_ALREADY_USED", "This confirmation id has expired. It was already used to place an order.", {
        order_id: existing.id,
      });
    }
    if (existing) return { created: false, order: await showOrder(tx, existing) };
    if (expired) {
      throw new AppError(409, "PREVIEW_EXPIRED", "This confirmation id has expired. Make a new preview and confirm it.");
    }

    if (preview.totalPaise > LARGE_ORDER_PAISE && !input.confirm_large_order) {
      throw new AppError(
        409,
        "SECOND_CONFIRMATION_NEEDED",
        `The total is ₹${inRupees(preview.totalPaise)}, above ₹${inRupees(LARGE_ORDER_PAISE)}. ` +
          "Ask the user to confirm this amount once more, then place it with confirm_large_order: true.",
        { total: inRupees(preview.totalPaise) },
      );
    }

    const cart = await lockCart(tx, user.id);
    if (cart.version !== preview.cartVersion) throw outdated("CART_CHANGED", "The cart has changed");

    // Read again inside the transaction: the profile may have changed since this request began.
    const [current] = await tx.select().from(users).where(eq(users.id, user.id));
    const quote = await quoteCart(tx, current!, cart.id, limitsInput.parse(preview.limits));
    if (!quote) throw outdated("CART_CHANGED", "The cart has changed");
    if (quote.problems.length > 0) refuse(quote.problems);

    const shown = new Map(preview.items.map((line) => [line.dish_id, line.unit_price_paise]));
    const items = linesOf(quote);
    if (items.some((line) => shown.get(line.dish_id) !== line.unit_price_paise)) {
      throw outdated("PRICE_CHANGED", "A price has changed");
    }
    if (
      preview.deliveryAddress !== current!.address ||
      preview.deliveryLat !== quote.to.lat ||
      preview.deliveryLng !== quote.to.lng
    ) {
      throw outdated("ADDRESS_CHANGED", "The delivery address has changed");
    }
    if (quote.etaMinutes > preview.etaMinutes) throw outdated("ETA_CHANGED", "Delivery has become slower");

    const placedAt = new Date();
    const [order] = await tx
      .insert(orders)
      .values({
        userId: user.id,
        previewId: preview.id,
        restaurantId: quote.restaurant.id,
        totalPaise: quote.totalPaise,
        deliveryAddress: preview.deliveryAddress,
        deliveryLat: preview.deliveryLat,
        deliveryLng: preview.deliveryLng,
        placedAt,
        ...schedule(placedAt, quote.prepMinutes, quote.etaMinutes - quote.prepMinutes, speed),
      })
      .returning();
    await tx.insert(orderItems).values(
      items.map((line) => ({
        orderId: order!.id,
        dishId: line.dish_id,
        name: line.name,
        unitPricePaise: line.unit_price_paise,
        quantity: line.quantity,
      })),
    );
    await tx.insert(orderEvents).values({ orderId: order!.id, status: "PLACED", occurredAt: placedAt });
    await emptyCart(tx, cart.id);
    return { created: true, order: await showOrder(tx, order!) };
  });
}

// Tracking ------------------------------------------------------------------

const LIST_LENGTH = 20;

/** Another user's order looks the same as one that does not exist. */
async function findOrder(db: Queryable, user: User, id: string): Promise<Order> {
  const [order] = await db.select().from(orders).where(and(eq(orders.id, id), eq(orders.userId, user.id)));
  if (!order) throw new AppError(404, "ORDER_NOT_FOUND", "There is no such order.");
  return order;
}

export async function trackOrder(db: Db, user: User, id: string) {
  await advanceDueOrders(db, user.id);
  return showOrder(db, await findOrder(db, user, id));
}

/** For "where is my order?", when no id is known. */
export async function trackLatestOrder(db: Db, user: User) {
  const [latest] = await listOrders(db, user, 1);
  if (!latest) throw new AppError(404, "ORDER_NOT_FOUND", "This user has no orders yet.");
  return latest;
}

/** The user's latest orders, newest first. */
export async function listOrders(db: Db, user: User, length = LIST_LENGTH) {
  await advanceDueOrders(db, user.id);
  const latest = await db
    .select()
    .from(orders)
    .where(eq(orders.userId, user.id))
    .orderBy(desc(orders.placedAt))
    .limit(length);
  return showOrders(db, latest);
}

export async function cancelUserOrder(db: Db, user: User, id: string) {
  const { id: ownId } = await findOrder(db, user, id);
  return showOrder(db, await cancelOrder(db, ownId));
}

async function showOrder(db: Queryable, order: Order) {
  const [shown] = await showOrders(db, [order]);
  return shown!;
}

async function showOrders(db: Queryable, list: Order[]) {
  if (list.length === 0) return [];
  const ids = list.map((order) => order.id);
  const items = await db.select().from(orderItems).where(inArray(orderItems.orderId, ids)).orderBy(asc(orderItems.dishId));
  const events = await db.select().from(orderEvents).where(inArray(orderEvents.orderId, ids));
  // Not by time, because two steps can share one time when the restaurant is next door.
  events.sort((a, b) => ORDER_STATUSES.indexOf(a.status) - ORDER_STATUSES.indexOf(b.status));
  const places = await db
    .select({ id: restaurants.id, name: restaurants.name })
    .from(restaurants)
    .where(inArray(restaurants.id, list.map((order) => order.restaurantId)));

  return list.map((order) => ({
    id: order.id,
    status: order.status,
    can_cancel: canCancel(order),
    restaurant: places.find((place) => place.id === order.restaurantId)!,
    items: showLines(
      items
        .filter((item) => item.orderId === order.id)
        .map((item) => ({
          dish_id: item.dishId,
          name: item.name,
          unit_price_paise: item.unitPricePaise,
          quantity: item.quantity,
        })),
    ),
    total: inRupees(order.totalPaise),
    delivery_address: order.deliveryAddress,
    placed_at: order.placedAt.toISOString(),
    /** Null once cancelled. */
    estimated_delivery_at: order.status === "CANCELLED" ? null : order.deliveredDueAt.toISOString(),
    history: events
      .filter((event) => event.orderId === order.id)
      .map((event) => ({ status: event.status, at: event.occurredAt.toISOString() })),
    payment: "simulated" as const,
  }));
}
