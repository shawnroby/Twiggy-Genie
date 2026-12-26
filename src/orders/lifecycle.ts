// How an order moves: PLACED, ACCEPTED, PREPARING, OUT_FOR_DELIVERY, DELIVERED, or CANCELLED before cooking starts.
import { and, eq, lte, min, notInArray, sql } from "drizzle-orm";
import type { Db, Queryable } from "../db/client.ts";
import { orderEvents, orders } from "../db/schema.ts";
import { AppError } from "../errors.ts";

export type Order = typeof orders.$inferSelect;

/**
 * When an order reaches each step. Fixed when the order is placed, so tracking stays correct after a restart.
 * `speed` 60 makes a 30-minute delivery take 30 seconds.
 */
export function schedule(placedAt: Date, prepMinutes: number, travelMinutes: number, speed: number) {
  const after = (minutes: number) => new Date(placedAt.getTime() + (minutes * 60_000) / speed);
  return {
    acceptedDueAt: after(prepMinutes * 0.1),
    preparingDueAt: after(prepMinutes * 0.2),
    outForDeliveryDueAt: after(prepMinutes),
    deliveredDueAt: after(prepMinutes + travelMinutes),
  };
}

const steps = (order: Order) =>
  [
    { status: "ACCEPTED", dueAt: order.acceptedDueAt },
    { status: "PREPARING", dueAt: order.preparingDueAt },
    { status: "OUT_FOR_DELIVERY", dueAt: order.outForDeliveryDueAt },
    { status: "DELIVERED", dueAt: order.deliveredDueAt },
  ] as const;

/** The steps an order has not reached yet. */
function stepsLeft(order: Order) {
  if (order.status === "CANCELLED") return [];
  const all = steps(order);
  return all.slice(all.findIndex((step) => step.status === order.status) + 1);
}

export const canCancel = (order: Order) => order.status === "PLACED" || order.status === "ACCEPTED";

/** The same as `stepsLeft(order)[0].dueAt`, for the database. Null when the order has ended. */
const nextDueAt = sql<Date | null>`CASE ${orders.status}
  WHEN 'PLACED' THEN ${orders.acceptedDueAt}
  WHEN 'ACCEPTED' THEN ${orders.preparingDueAt}
  WHEN 'PREPARING' THEN ${orders.outForDeliveryDueAt}
  WHEN 'OUT_FOR_DELIVERY' THEN ${orders.deliveredDueAt}
END`;
// Written like the condition of orders_active_idx, so the database can use that index.
const isActive = notInArray(orders.status, ["DELIVERED", "CANCELLED"]);

/**
 * Locks an order and applies every step that is already due, at the time it was due.
 * The timer, tracking and cancelling all come through here, so they take turns.
 */
async function lockAndAdvance(tx: Queryable, orderId: string): Promise<Order> {
  const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for("update");
  const now = Date.now();
  const due = stepsLeft(order!).filter((step) => step.dueAt.getTime() <= now);
  const last = due.at(-1);
  if (!last) return order!;

  await tx
    .insert(orderEvents)
    .values(due.map((step) => ({ orderId, status: step.status, occurredAt: step.dueAt })));
  await tx.update(orders).set({ status: last.status }).where(eq(orders.id, orderId));
  return { ...order!, status: last.status };
}

/** Brings orders up to date: one user's, or everyone's. */
export async function advanceDueOrders(db: Db, userId?: string): Promise<void> {
  const due = await db
    .select({ id: orders.id })
    .from(orders)
    .where(and(isActive, lte(nextDueAt, new Date()), userId === undefined ? undefined : eq(orders.userId, userId)));
  for (const { id } of due) await db.transaction((tx) => lockAndAdvance(tx, id));
}

/** When the next step of any order is due. */
export async function nextStepAt(db: Db): Promise<Date | null> {
  const [row] = await db.select({ at: min(nextDueAt).mapWith(orders.acceptedDueAt) }).from(orders).where(isActive);
  return row?.at ?? null;
}

/** Cancelling a cancelled order again changes nothing, so a retry is safe. */
export async function cancelOrder(db: Db, orderId: string): Promise<Order> {
  const { order, refused } = await db.transaction(async (tx) => {
    const order = await lockAndAdvance(tx, orderId);
    if (order.status === "CANCELLED") return { order, refused: false };
    // Not thrown here, because that would undo the steps just applied.
    if (!canCancel(order)) return { order, refused: true };
    await tx.insert(orderEvents).values({ orderId, status: "CANCELLED", occurredAt: new Date() });
    const [cancelled] = await tx.update(orders).set({ status: "CANCELLED" }).where(eq(orders.id, orderId)).returning();
    return { order: cancelled!, refused: false };
  });
  if (refused) {
    const reason = order.status === "DELIVERED" ? "has been delivered" : "is already being prepared";
    throw new AppError(409, "CANNOT_CANCEL", `This order ${reason}, so it can no longer be cancelled.`, {
      status: order.status,
    });
  }
  return order;
}
