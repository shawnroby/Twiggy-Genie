import { asc, eq, sql } from "drizzle-orm";
import { describe, expect, test, vi } from "vitest";
import { orderEvents, orders } from "../src/db/schema.ts";
import { Simulator } from "../src/orders/simulator.ts";
import { startApi } from "./helpers.ts";

const { db, request } = startApi();
// A 25-minute delivery takes one second here.
const fast = startApi({ simulatorSpeed: 1500 });

const ALL_STEPS = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];

/** Places an order for one Masala Dosa: 15 minutes of prep and 10 of travel. */
async function placeOrder(api: { request: typeof request } = { request }, token?: string) {
  const profile = { diet: "veg", allergens: [], city: "Bengaluru" };
  const user = token ?? (await api.request("POST", "/api/eval/token", profile)).body.token;
  await api.request("POST", "/api/cart/items", { dish_id: "D2101" }, user);
  const preview = await api.request("POST", "/api/orders/preview", undefined, user);
  const placed = await api.request("POST", "/api/orders", { confirmation_id: preview.body.confirmation_id }, user);
  expect(placed.status).toBe(201);
  const id = placed.body.id as string;
  return {
    id,
    token: user as string,
    placed: placed.body,
    track: () => api.request("GET", `/api/orders/${id}`, undefined, user),
    cancel: () => api.request("POST", `/api/orders/${id}/cancel`, undefined, user),
  };
}

/** Makes an order look as if it had been placed this many minutes earlier. */
async function pass(id: string, minutes: number) {
  const earlier = (column: any) => sql`${column} - make_interval(secs => ${minutes * 60})`;
  await db.update(orders).set({
    placedAt: earlier(orders.placedAt),
    acceptedDueAt: earlier(orders.acceptedDueAt),
    preparingDueAt: earlier(orders.preparingDueAt),
    outForDeliveryDueAt: earlier(orders.outForDeliveryDueAt),
    deliveredDueAt: earlier(orders.deliveredDueAt),
  }).where(eq(orders.id, id));
  await db.update(orderEvents).set({ occurredAt: earlier(orderEvents.occurredAt) }).where(eq(orderEvents.orderId, id));
}

const steps = (reply: any) => reply.body.history.map((event: any) => event.status);
const stored = async (from: typeof db, id: string) =>
  (await from.select().from(orders).where(eq(orders.id, id)))[0]!;
const events = async (from: typeof db, id: string) =>
  from.select().from(orderEvents).where(eq(orderEvents.orderId, id)).orderBy(asc(orderEvents.occurredAt));

describe("simulator", () => {
  test("delivers several orders on its own, with every step at its due time", async () => {
    const placed = await Promise.all([placeOrder(fast), placeOrder(fast), placeOrder(fast)]);
    // Looks at the database directly, because reading through the API would also apply due steps.
    await vi.waitFor(async () => {
      for (const { id } of placed) expect((await stored(fast.db, id)).status).toBe("DELIVERED");
    }, { timeout: 5000, interval: 50 });
    for (const { id } of placed) {
      const order = await stored(fast.db, id);
      const history = await events(fast.db, id);
      expect(history.map((event) => event.status)).toEqual(ALL_STEPS);
      expect(history.map((event) => event.occurredAt)).toEqual([
        order.placedAt, order.acceptedDueAt, order.preparingDueAt, order.outForDeliveryDueAt, order.deliveredDueAt,
      ]);
    }
  });

  test("catches up at start-up on steps missed while it was not running", async () => {
    const { id } = await placeOrder();
    await pass(id, 16);
    const restarted = new Simulator(db);
    restarted.wake();
    await vi.waitFor(async () => expect((await stored(db, id)).status).toBe("OUT_FOR_DELIVERY"), { timeout: 3000 });
    await restarted.stop();
    expect((await events(db, id)).map((event) => event.status)).toEqual(ALL_STEPS.slice(0, 4));
  });

  test("leaves the database alone while nothing is due", async () => {
    await placeOrder();
    const idle = new Simulator(db);
    idle.wake();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const query = vi.spyOn(db, "select");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(query).not.toHaveBeenCalled();
    query.mockRestore();
    await idle.stop();
  });

  test("two servers at once apply each step once", async () => {
    const { id } = await placeOrder();
    await pass(id, 30);
    const servers = Array.from({ length: 4 }, () => new Simulator(db));
    for (const server of servers) server.wake();
    await vi.waitFor(async () => expect((await stored(db, id)).status).toBe("DELIVERED"), { timeout: 3000 });
    await Promise.all(servers.map((server) => server.stop()));
    expect((await events(db, id)).map((event) => event.status)).toEqual(ALL_STEPS);
  });
});

describe("tracking", () => {
  test.each([
    [0, "PLACED", true],
    [1.6, "ACCEPTED", true],
    [3.1, "PREPARING", false],
    [15.1, "OUT_FOR_DELIVERY", false],
    [25.1, "DELIVERED", false],
  ])("after %s minutes the order is %s", async (minutes, status, canCancel) => {
    const order = await placeOrder();
    await pass(order.id, minutes);
    const reply = await order.track();
    expect(reply).toMatchObject({ status: 200, body: { id: order.id, status, can_cancel: canCancel } });
    expect(steps(reply)).toEqual(ALL_STEPS.slice(0, ALL_STEPS.indexOf(status) + 1));
    expect((await order.track()).body).toEqual(reply.body);
  });

  test("lists this user's orders, newest first and up to date", async () => {
    const first = await placeOrder();
    await pass(first.id, 30);
    const second = await placeOrder(undefined, first.token);
    await placeOrder();
    const { body } = await request("GET", "/api/orders", undefined, first.token);
    expect(body.orders.map((order: any) => [order.id, order.status])).toEqual([
      [second.id, "PLACED"], [first.id, "DELIVERED"],
    ]);
    expect(body.orders[1].items).toEqual(first.placed.items);
    expect(body.orders[1].history).toHaveLength(5);
  });

  test("hides other users' orders", async () => {
    const mine = await placeOrder();
    const theirs = await placeOrder();
    for (const [method, path] of [["GET", ""], ["POST", "/cancel"]] as const) {
      const reply = await request(method, `/api/orders/${mine.id}${path}`, undefined, theirs.token);
      expect(reply).toMatchObject({ status: 404, body: { error: { code: "ORDER_NOT_FOUND" } } });
    }
    expect((await mine.track()).body.status).toBe("PLACED");
    expect((await request("GET", "/api/orders/latest", undefined, mine.token)).status).toBe(400);
  });
});

describe("cancellation", () => {
  test.each([[0, ["PLACED"]], [1.6, ["PLACED", "ACCEPTED"]]])(
    "works after %s minutes, and can be repeated", async (minutes, before) => {
      const order = await placeOrder();
      await pass(order.id, minutes as number);
      const reply = await order.cancel();
      expect(reply).toMatchObject({
        status: 200, body: { status: "CANCELLED", can_cancel: false, estimated_delivery_at: null },
      });
      expect(steps(reply)).toEqual([...(before as string[]), "CANCELLED"]);
      expect(await order.cancel()).toMatchObject({ status: 200, body: reply.body });
      // Time passing changes nothing any more.
      await pass(order.id, 60);
      expect((await order.track()).body.status).toBe("CANCELLED");
    },
  );

  test.each([[3.1, "PREPARING"], [15.1, "OUT_FOR_DELIVERY"], [25.1, "DELIVERED"]])(
    "is refused after %s minutes, even if the timer is late", async (minutes, status) => {
      const order = await placeOrder();
      await pass(order.id, minutes);
      expect(await order.cancel()).toMatchObject({
        status: 409, body: { error: { code: "CANNOT_CANCEL", details: { status } } },
      });
      expect((await stored(db, order.id)).status).toBe(status);
    },
  );

  test("an order is never both cancelled and cooked", async () => {
    const outcomes = new Set<string>();
    for (let round = 0; round < 20; round++) {
      const order = await placeOrder();
      // Cooking starts just before the cancellation in the first rounds, and just after it in the last ones.
      await pass(order.id, 3 - (round * 10) / 60_000);
      await Promise.all([order.cancel(), order.track(), order.cancel()]);
      const history = (await events(db, order.id)).map((event) => event.status);
      expect(history.includes("CANCELLED") && history.includes("PREPARING")).toBe(false);
      outcomes.add((await stored(db, order.id)).status);
    }
    expect([...outcomes].sort()).toEqual(["CANCELLED", "PREPARING"]);
  });
});
