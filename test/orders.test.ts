import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import {
  cartItems, carts, dishes, orderEvents, orderItems, orderPreviews, orders, restaurants,
} from "../src/db/schema.ts";
import { startApi } from "./helpers.ts";

const { db, request } = startApi();

// Dishes of R085, an open restaurant in Bengaluru.
const DOSA = "D2101"; // Masala Dosa, veg, no allergens, ₹272, 15 minutes
const IDLI = "D2102"; // Idli Sambar, veg, no allergens, ₹409, 12 minutes
const LEMON_RICE = "D2103"; // contains peanut
const OTHER_RESTAURANT = "D0001"; // R001, also in Bengaluru

class Customer {
  readonly token: string;
  constructor(token: string) {
    this.token = token;
  }
  static async new(profile: object = {}) {
    const body = { diet: "veg", allergens: ["peanut"], city: "Bengaluru", ...profile };
    return new Customer((await request("POST", "/api/eval/token", body)).body.token);
  }
  send = (method: string, path: string, body?: unknown) => request(method, `/api${path}`, body, this.token);
  cart = () => this.send("GET", "/cart");
  add = (dish_id: string, extra: object = {}) => this.send("POST", "/cart/items", { dish_id, ...extra });
  set = (dish_id: string, quantity: number) => this.send("PATCH", `/cart/items/${dish_id}`, { quantity });
  change = (profile: object) => this.send("PATCH", "/me", profile);
  preview = (limits?: object) => this.send("POST", "/orders/preview", limits);
  place = (confirmation_id: string, extra: object = {}) => this.send("POST", "/orders", { confirmation_id, ...extra });
}

/** A customer whose cart holds one Masala Dosa, already previewed. */
async function readyToPlace(profile: object = {}, limits?: object) {
  const customer = await Customer.new(profile);
  await customer.add(DOSA);
  const preview = await customer.preview(limits);
  expect(preview.status).toBe(200);
  return { customer, id: preview.body.confirmation_id as string, preview: preview.body };
}

async function withRow(table: typeof dishes | typeof restaurants, id: string, change: object, work: () => Promise<void>) {
  const [before] = await db.select().from(table).where(eq(table.id, id));
  await db.update(table).set(change).where(eq(table.id, id));
  try {
    await work();
  } finally {
    await db.update(table).set(before!).where(eq(table.id, id));
  }
}

const refused = (code: string, status = 409) => ({ status, body: { error: { code } } });
const codes = (reply: any) => (reply.body.problems ?? reply.body.error.details.problems).map((problem: any) => problem.code);
const ordersOf = async (previewId: string) => db.select().from(orders).where(eq(orders.previewId, previewId));

describe("cart", () => {
  test("starts empty, adds up, changes and empties", async () => {
    const customer = await Customer.new();
    const empty = { restaurant: null, items: [], total: 0, eta_minutes: null, problems: [] };
    expect((await customer.cart()).body).toEqual(empty);

    await customer.add(DOSA);
    await customer.add(DOSA, { quantity: 2 });
    const { status, body } = await customer.add(IDLI.toLowerCase());
    expect(status).toBe(200);
    expect(body).toMatchObject({
      restaurant: { id: "R085", is_open: true },
      items: [
        { dish_id: DOSA, quantity: 3, unit_price: 272, line_total: 816, suitable: true },
        { dish_id: IDLI, quantity: 1, unit_price: 409, line_total: 409, suitable: true },
      ],
      total: 1225,
      eta_minutes: 25, // the slowest dish, 15, plus 10 of travel
      problems: [],
    });
    expect((await customer.cart()).body).toEqual(body);

    expect((await customer.set(DOSA, 1)).body.total).toBe(681);
    expect((await customer.set(DOSA, 1)).body.total).toBe(681);
    expect((await customer.set(DOSA, 0)).body.items).toHaveLength(1);
    expect((await customer.send("DELETE", `/cart/items/${IDLI}`)).body).toEqual(empty);
    expect((await customer.send("DELETE", `/cart/items/${IDLI}`)).body).toEqual(empty);
    // An emptied cart is free to use another restaurant.
    expect((await customer.add(OTHER_RESTAURANT)).status).toBe(200);
  });

  test("belongs to one user", async () => {
    const [mine, theirs] = [await Customer.new(), await Customer.new()];
    await mine.add(DOSA);
    expect((await theirs.cart()).body.items).toEqual([]);
  });

  test("holds one restaurant, unless told to start again", async () => {
    const customer = await Customer.new();
    await customer.add(DOSA);
    expect(await customer.add(OTHER_RESTAURANT)).toMatchObject(refused("DIFFERENT_RESTAURANT"));
    expect((await customer.cart()).body.items).toMatchObject([{ dish_id: DOSA }]);
    const replaced = await customer.add(OTHER_RESTAURANT, { replace_cart: true });
    expect(replaced.body).toMatchObject({ restaurant: { id: "R001" }, items: [{ dish_id: OTHER_RESTAURANT }] });
  });

  test("refuses dishes the user should not be served", async () => {
    const customer = await Customer.new();
    expect(await customer.add(LEMON_RICE)).toMatchObject(refused("ALLERGEN_CONFLICT"));
    expect(await customer.add("D0002")).toMatchObject(refused("DIET_CONFLICT"));
    expect(await customer.add("D9999")).toMatchObject(refused("DISH_NOT_FOUND", 404));
    expect(await (await Customer.new({ city: "Delhi" })).add(DOSA)).toMatchObject(refused("OUTSIDE_DELIVERY_AREA"));
    const [closed] = await db.select().from(dishes).where(eq(dishes.restaurantId, "R013")).limit(1);
    const anyone = await Customer.new({ diet: "nonveg", allergens: [] });
    expect(await anyone.add(closed!.id)).toMatchObject(refused("RESTAURANT_CLOSED"));

    await withRow(dishes, DOSA, { allergens: null }, async () => {
      expect(await customer.add(DOSA)).toMatchObject(refused("ALLERGEN_UNKNOWN"));
      expect((await anyone.add(DOSA)).status).toBe(200);
    });
    await withRow(dishes, DOSA, { isAvailable: false }, async () => {
      expect(await customer.add(DOSA)).toMatchObject(refused("DISH_UNAVAILABLE"));
    });
    expect((await customer.cart()).body.items).toEqual([]);
  });

  test("a changed profile marks dishes that no longer fit, and they can still be removed", async () => {
    const { customer, id } = await readyToPlace();
    await customer.change({ diet: "jain" }); // Masala Dosa is not Jain-friendly
    const cart = await customer.cart();
    expect(cart.body.items[0].suitable).toBe(false);
    expect(codes(cart)).toEqual(["DIET_CONFLICT"]);
    expect(await customer.preview()).toMatchObject(refused("DIET_CONFLICT"));
    expect(await customer.place(id)).toMatchObject(refused("DIET_CONFLICT"));
    expect((await customer.set(DOSA, 0)).body.items).toEqual([]);
  });

  test("ten additions at once are all counted", async () => {
    const customer = await Customer.new();
    await Promise.all(Array.from({ length: 10 }, () => customer.add(DOSA)));
    expect((await customer.cart()).body.items[0].quantity).toBe(10);
  });

  test("limits quantities and refuses bad input", async () => {
    const customer = await Customer.new();
    await customer.add(DOSA, { quantity: 100 });
    expect(await customer.add(DOSA)).toMatchObject(refused("QUANTITY_LIMIT", 400));
    for (const quantity of [0, -1, 1.5, 101, "2"]) {
      expect(await customer.add(DOSA, { quantity })).toMatchObject(refused("INVALID_INPUT", 400));
    }
    expect(await customer.send("PATCH", `/cart/items/${DOSA}`)).toMatchObject(refused("INVALID_INPUT", 400));
    expect((await customer.cart()).body.items[0].quantity).toBe(100);
  });
});

describe("preview", () => {
  test("shows the order and returns a confirmation id for ten minutes", async () => {
    const { preview } = await readyToPlace({ budget: 300 });
    expect(preview).toMatchObject({
      restaurant: { id: "R085" },
      items: [{ dish_id: DOSA, quantity: 1, unit_price: 272, line_total: 272 }],
      total: 272,
      eta_minutes: 25,
      delivery: { address: null, city: "Bengaluru", to_city_centre: true },
      limits: { max_total: 300, max_eta: null },
      payment: "simulated",
    });
    const minutes = (new Date(preview.expires_at).getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(9.9);
    expect(minutes).toBeLessThanOrEqual(10);
  });

  test("an empty cart cannot be previewed", async () => {
    expect(await (await Customer.new()).preview()).toMatchObject(refused("CART_EMPTY"));
  });

  test("blocks a total over budget unless a higher limit is stated", async () => {
    const customer = await Customer.new({ budget: 500 });
    await customer.add(DOSA, { quantity: 2 });
    expect(codes(await customer.cart())).toEqual(["OVER_BUDGET"]);
    const blocked = await customer.preview();
    expect(blocked).toMatchObject(refused("OVER_BUDGET"));
    expect(blocked.body.error.details.total).toBe(544);
    expect(await customer.preview({ max_total: 543.99 })).toMatchObject(refused("OVER_BUDGET"));
    expect((await customer.preview({ max_total: 544 })).status).toBe(200);
  });

  test("applies limits stated for this order, and reports every problem", async () => {
    const customer = await Customer.new({ allergens: [] });
    await customer.add("D2107"); // Rava Upma: gluten and tree nut, ₹272
    const reply = await customer.preview({ max_total: 200, max_eta: 15, avoid_allergens: ["wheat"], diet: "jain" });
    expect(codes(reply)).toEqual(["ALLERGEN_CONFLICT", "OVER_BUDGET", "TOO_SLOW"]);
    expect(await customer.preview({ max_totel: 200 })).toMatchObject(refused("INVALID_INPUT", 400));
  });
});

describe("placement", () => {
  test("the project's example goes from search to a placed order", async () => {
    const customer = await Customer.new();
    const limits = "max_price=300&max_eta=30&min_spice=3";
    const found = await customer.send("GET", `/restaurants?${limits}`);
    await customer.add(found.body.restaurants[0].dishes[0].id);
    const preview = await customer.preview({ max_total: 300, max_eta: 30, avoid_allergens: ["peanut"] });
    const placed = await customer.place(preview.body.confirmation_id);
    expect(placed.status).toBe(201);
    expect(placed.body).toMatchObject({ status: "PLACED", total: preview.body.total, items: preview.body.items });
    expect((await customer.cart()).body.items).toEqual([]);
  });

  test("stores the order, its items, its first event and a timetable", async () => {
    const { customer, id } = await readyToPlace({}, { max_eta: 30 });
    const { body } = await customer.place(id);
    const [order] = await ordersOf(id);
    expect(await db.select().from(orderItems).where(eq(orderItems.orderId, body.id))).toEqual([
      { orderId: body.id, dishId: DOSA, name: "Masala Dosa", unitPricePaise: 27200, quantity: 1 },
    ]);
    const events = await db.select().from(orderEvents).where(eq(orderEvents.orderId, body.id));
    expect(events.map((event) => event.status)).toEqual(["PLACED"]);
    // 15 minutes of prep and 10 of travel.
    const minutes = [order!.acceptedDueAt, order!.preparingDueAt, order!.outForDeliveryDueAt, order!.deliveredDueAt]
      .map((time) => (time.getTime() - order!.placedAt.getTime()) / 60_000);
    expect(minutes).toEqual([1.5, 3, 15, 25]);
  });

  test("the same confirmation id returns the same order until it expires, and never a second one", async () => {
    const { customer, id } = await readyToPlace();
    const first = await customer.place(id);
    await customer.add(IDLI);
    const again = await customer.place(id);
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.body).toEqual(first.body);
    expect((await customer.cart()).body.items).toHaveLength(1);

    await db.update(orderPreviews).set({ expiresAt: new Date(0) }).where(eq(orderPreviews.id, id));
    const late = await customer.place(id);
    expect(late).toMatchObject(refused("PREVIEW_ALREADY_USED"));
    expect(late.body.error.details.order_id).toBe(first.body.id);
    expect(await ordersOf(id)).toHaveLength(1);
  });

  test("a total above ₹2,000 needs a second confirmation", async () => {
    const customer = await Customer.new();
    await customer.add(DOSA, { quantity: 7 }); // ₹1,904
    expect((await customer.preview()).body.needs_second_confirmation).toBe(false);
    await customer.add(DOSA); // ₹2,176
    const preview = await customer.preview();
    expect(preview.body.needs_second_confirmation).toBe(true);
    const id = preview.body.confirmation_id;
    expect(await customer.place(id)).toMatchObject(refused("SECOND_CONFIRMATION_NEEDED"));
    expect(await ordersOf(id)).toEqual([]);
    expect((await customer.place(id, { confirm_large_order: true })).status).toBe(201);
  });

  test("placements at the same moment make one order", async () => {
    const { customer, id } = await readyToPlace();
    const replies = await Promise.all([1, 2, 3, 4, 5].map(() => customer.place(id)));
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 200, 200, 200, 201]);
    expect(await ordersOf(id)).toHaveLength(1);
  });

  test("two previews of one cart make one order", async () => {
    const { customer, id } = await readyToPlace();
    const second = (await customer.preview()).body.confirmation_id;
    const replies = await Promise.all([customer.place(id), customer.place(second)]);
    expect(replies.map((reply) => reply.status).sort()).toEqual([201, 409]);
    expect(replies.find((reply) => reply.status === 409)).toMatchObject(refused("CART_CHANGED"));
  });

  test("needs this user's own confirmation id", async () => {
    const { customer, id } = await readyToPlace();
    const stranger = await Customer.new();
    expect(await stranger.place(id)).toMatchObject(refused("PREVIEW_NOT_FOUND", 404));
    expect(await customer.place("yes")).toMatchObject(refused("INVALID_INPUT", 400));
    expect(await customer.send("POST", "/orders")).toMatchObject(refused("INVALID_INPUT", 400));
    expect(await customer.place("7d9f4a52-3c1e-4b60-9a57-2f1f0c3b8d11")).toMatchObject(refused("PREVIEW_NOT_FOUND", 404));
  });

  // Each case: what changes between preview and placement, and the refusal it must cause.
  test.each([
    ["the price rises", { table: dishes, id: DOSA }, { pricePaise: 27300 }, "PRICE_CHANGED"],
    ["the price falls", { table: dishes, id: DOSA }, { pricePaise: 100 }, "PRICE_CHANGED"],
    ["the dish sells out", { table: dishes, id: DOSA }, { isAvailable: false }, "DISH_UNAVAILABLE"],
    ["peanut is added", { table: dishes, id: DOSA }, { allergens: ["peanut"] }, "ALLERGEN_CONFLICT"],
    ["cooking takes longer", { table: dishes, id: DOSA }, { prepMinutes: 16 }, "ETA_CHANGED"],
    ["it misses the stated time", { table: dishes, id: DOSA }, { prepMinutes: 25 }, "TOO_SLOW"],
    ["the restaurant closes", { table: restaurants, id: "R085" }, { isOpen: false }, "RESTAURANT_CLOSED"],
  ])("is refused when %s", async (_name, row, change, code) => {
    const { customer, id } = await readyToPlace({}, { max_eta: 30 });
    await withRow(row.table, row.id, change, async () => {
      expect(await customer.place(id)).toMatchObject(refused(code));
    });
    expect(await ordersOf(id)).toEqual([]);
    expect((await customer.cart()).body.items).toHaveLength(1);
    // Nothing else changed, so the same id works once the cause is gone.
    expect((await customer.place(id)).status).toBe(201);
  });

  test.each([
    ["the cart changes", (customer: Customer) => customer.add(IDLI), "CART_CHANGED"],
    ["the cart changes and changes back", async (customer: Customer) => {
      await customer.set(DOSA, 2);
      return customer.set(DOSA, 1);
    }, "CART_CHANGED"],
    ["the cart is emptied", (customer: Customer) => customer.set(DOSA, 0), "CART_CHANGED"],
    ["the address changes", (customer: Customer) => customer.change({ address: "221B Baker Street" }), "ADDRESS_CHANGED"],
    ["the user moves city", (customer: Customer) => customer.change({ city: "Pune" }), "OUTSIDE_DELIVERY_AREA"],
    ["the budget is lowered", (customer: Customer) => customer.change({ budget: 100 }), "OVER_BUDGET"],
  ])("is refused when %s", async (_name, change, code) => {
    const { customer, id } = await readyToPlace();
    expect((await change(customer)).status).toBe(200);
    expect(await customer.place(id)).toMatchObject(refused(code));
    expect(await ordersOf(id)).toEqual([]);
  });

  test("is refused after ten minutes", async () => {
    const { customer, id } = await readyToPlace();
    await db.update(orderPreviews).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(orderPreviews.id, id));
    expect(await customer.place(id)).toMatchObject(refused("PREVIEW_EXPIRED"));
  });

  test("adding to the cart while placing never loses the dish or changes the order", async () => {
    for (let round = 0; round < 10; round++) {
      const { customer, id } = await readyToPlace();
      const [placed] = await Promise.all([customer.place(id), customer.add(IDLI)]);
      const cart = (await customer.cart()).body.items.map((item: any) => item.dish_id);
      if (placed.status === 201) {
        expect(placed.body.items).toHaveLength(1);
        expect(cart).toEqual([IDLI]);
      } else {
        expect(placed).toMatchObject(refused("CART_CHANGED"));
        expect(cart).toEqual([DOSA, IDLI]);
      }
    }
  });
});

test("every cart left behind matches its items", async () => {
  const rows = await db.select().from(carts).leftJoin(cartItems, eq(cartItems.cartId, carts.id));
  for (const row of rows) expect(row.carts.restaurantId).toBe(row.cart_items?.restaurantId ?? null);
});
