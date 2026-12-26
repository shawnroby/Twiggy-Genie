import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { dishes, restaurants } from "../src/db/schema.ts";
import { travelMinutes } from "../src/geo.ts";
import { startApi } from "./helpers.ts";

const { db, request } = startApi();

async function tokenFor(profile: object = {}): Promise<string> {
  const body = { diet: "nonveg", allergens: [], city: "Bengaluru", ...profile };
  return (await request("POST", "/api/eval/token", body)).body.token;
}

async function search(token: string, query: Record<string, string | number> = {}) {
  const params = new URLSearchParams(Object.entries(query).map(([key, value]) => [key, String(value)]));
  return request("GET", `/api/restaurants?${params}`, undefined, token);
}

const everything = { limit: 50, dishes_per_restaurant: 25 };
const dishesIn = (reply: any): any[] => reply.body.restaurants.flatMap((restaurant: any) => restaurant.dishes);
const cityRows = (city: string) =>
  db.select({ restaurant: restaurants, dish: dishes }).from(dishes)
    .innerJoin(restaurants, eq(restaurants.id, dishes.restaurantId)).where(eq(restaurants.city, city));
const ids = (list: { id: string }[]) => list.map(({ id }) => id).sort();

/** Runs `work` with some rows changed, then puts them back. */
async function withDish(id: string, change: Partial<typeof dishes.$inferInsert>, work: () => Promise<void>) {
  const [before] = await db.select().from(dishes).where(eq(dishes.id, id));
  await db.update(dishes).set(change).where(eq(dishes.id, id));
  try {
    await work();
  } finally {
    await db.update(dishes).set(before!).where(eq(dishes.id, id));
  }
}

describe("search", () => {
  test("the project's example: spicy, under ₹300, 30 minutes, no peanuts, vegetarian", async () => {
    const token = await tokenFor({ diet: "veg", allergens: ["peanut"] });
    const reply = await search(token, { ...everything, max_price: 300, max_eta: 30, min_spice: 3 });
    expect(reply.status).toBe(200);

    // Worked out separately from the dataset.
    const centre = { lat: 12.9716, lng: 77.5946 };
    const expected = (await cityRows("Bengaluru")).filter(({ restaurant, dish }) =>
      restaurant.isOpen && dish.vegType === "veg" && !dish.allergens!.includes("peanut") && dish.pricePaise <= 30000 &&
      dish.spiceLevel >= 3 && dish.prepMinutes + travelMinutes(restaurant, centre) <= 30);
    expect(expected.length).toBeGreaterThan(0);
    expect(ids(dishesIn(reply))).toEqual(ids(expected.map(({ dish }) => dish)));
  });

  test.each([
    ["jain", (dish: any) => dish.jainFriendly],
    ["veg", (dish: any) => dish.vegType === "veg"],
    ["eggetarian", (dish: any) => dish.vegType !== "nonveg"],
    ["nonveg", () => true],
  ])("a %s user gets every allowed dish and no other", async (diet, allowed) => {
    const reply = await search(await tokenFor({ diet, city: "Pune" }), { ...everything, include_closed: "true" });
    const expected = (await cityRows("Pune")).map(({ dish }) => dish).filter(allowed);
    expect(ids(dishesIn(reply))).toEqual(ids(expected));
  });

  test("a request can tighten the profile but not loosen it", async () => {
    const token = await tokenFor({ diet: "veg", allergens: ["dairy"] });
    const looser = await search(token, { ...everything, diet: "nonveg", avoid_allergens: "" });
    expect(looser.body.applied).toMatchObject({ diets: ["veg", "nonveg"], avoid_allergens: ["dairy"] });
    expect(dishesIn(looser).every((dish) => dish.veg_type === "veg" && !dish.allergens.includes("dairy"))).toBe(true);

    const tighter = await search(token, { ...everything, diet: "jain", avoid_allergens: "peanuts,gluten" });
    expect(tighter.body.applied.avoid_allergens).toEqual(["dairy", "gluten", "peanut"]);
    expect(dishesIn(tighter).length).toBeGreaterThan(0);
    for (const dish of dishesIn(tighter)) {
      expect(dish.jain_friendly).toBe(true);
      expect(dish.allergens).not.toEqual(expect.arrayContaining(["gluten"]));
      expect(dish.allergens).not.toEqual(expect.arrayContaining(["peanut"]));
    }
  });

  test("the default budget limits dish prices until a price is stated", async () => {
    const token = await tokenFor({ budget: 200 });
    const usual = await search(token, everything);
    expect(usual.body.applied.max_price).toBe(200);
    expect(Math.max(...dishesIn(usual).map((dish) => dish.price))).toBeLessThanOrEqual(200);
    const stated = await search(token, { ...everything, max_price: 400 });
    expect(Math.max(...dishesIn(stated).map((dish) => dish.price))).toBeGreaterThan(200);
  });

  test("closed restaurants appear only when asked for", async () => {
    const token = await tokenFor({ city: "Bengaluru" });
    const closed = (await cityRows("Bengaluru")).filter(({ restaurant }) => !restaurant.isOpen);
    expect(closed.length).toBeGreaterThan(0);
    const open = await search(token, everything);
    expect(open.body.restaurants.every((restaurant: any) => restaurant.is_open)).toBe(true);
    const all = await search(token, { ...everything, include_closed: "true" });
    expect(all.body.total_restaurants).toBe(20);
    expect(all.body.restaurants.some((restaurant: any) => !restaurant.is_open)).toBe(true);
  });

  test("an unknown-allergen dish is hidden from anyone with an allergy, and a sold-out dish from everyone", async () => {
    const [any, allergic] = [await tokenFor(), await tokenFor({ allergens: ["soy"] })];
    const has = async (token: string) => ids(dishesIn(await search(token, everything))).includes("D0001");
    expect([await has(any), await has(allergic)]).toEqual([true, true]);
    await withDish("D0001", { allergens: null }, async () => {
      expect([await has(any), await has(allergic)]).toEqual([true, false]);
    });
    await withDish("D0001", { isAvailable: false }, async () => {
      expect([await has(any), await has(allergic)]).toEqual([false, false]);
    });
  });

  test("text finds dishes first, and restaurants only when no dish fits", async () => {
    const token = await tokenFor();
    const biryani = dishesIn(await search(await tokenFor({ city: "Mumbai" }), { ...everything, q: "Chicken Biryanis" }));
    expect(biryani.length).toBeGreaterThan(0);
    expect(biryani.every((dish) => dish.name.startsWith("Hyderabadi Chicken Biryani"))).toBe(true);

    // R007 is "Dosa Junction 7", a dessert shop.
    const dosas = dishesIn(await search(token, { ...everything, q: "dosa" }));
    expect(dosas.every((dish) => dish.name.includes("Dosa"))).toBe(true);
    const shop = await search(token, { q: "dosa junction 7" });
    expect(shop.body.restaurants.map((restaurant: any) => restaurant.id)).toEqual(["R007"]);
  });

  test("filters by cuisine and rating, and lists the cuisines when one is unknown", async () => {
    const token = await tokenFor({ city: "Delhi" });
    const reply = await search(token, { cuisine: "dessert", min_rating: 3.5 });
    expect(reply.body.restaurants.length).toBeGreaterThan(0);
    for (const restaurant of reply.body.restaurants) {
      expect(restaurant.cuisine).toBe("Desserts");
      expect(restaurant.rating).toBeGreaterThanOrEqual(3.5);
    }
    const unknown = await search(token, { cuisine: "Italian" });
    expect(unknown).toMatchObject({ status: 400, body: { error: { code: "UNKNOWN_CUISINE" } } });
    expect(unknown.body.error.details.cuisines).toContain("Desserts");
  });

  test.each([
    ["eta", (restaurant: any) => restaurant.dishes[0].eta_minutes, (dish: any) => dish.eta_minutes],
    ["rating", (restaurant: any) => -restaurant.rating, (dish: any) => -dish.rating],
    ["price", (restaurant: any) => restaurant.dishes[0].price, (dish: any) => dish.price],
  ])("sorts by %s", async (sort, restaurantKey, dishKey) => {
    const { body } = await search(await tokenFor(), { ...everything, sort });
    const sorted = (values: number[]) => [...values].sort((a, b) => a - b);
    const order = body.restaurants.map(restaurantKey);
    expect(order).toEqual(sorted(order));
    for (const { dishes } of body.restaurants) expect(dishes.map(dishKey)).toEqual(sorted(dishes.map(dishKey)));
  });

  test("shortens long lists but reports the full counts", async () => {
    const { body } = await search(await tokenFor(), { limit: 2, dishes_per_restaurant: 3 });
    expect(body.restaurants).toHaveLength(2);
    expect(body.total_restaurants).toBeGreaterThan(2);
    expect(body.restaurants[0].dishes).toHaveLength(3);
    expect(body.restaurants[0].matching_dishes).toBe(25);
    expect(body.ruled_out).toBeUndefined();
  });

  test("says what ruled everything out when nothing matches", async () => {
    // Every prawn curry contains shellfish.
    const token = await tokenFor({ city: "Chennai", allergens: ["shellfish"] });
    const { body } = await search(token, { q: "prawn curry" });
    expect(body).toMatchObject({ total_restaurants: 0, restaurants: [] });
    const allergens = body.ruled_out.find((entry: any) => entry.limit === "allergens");
    expect(allergens.only_this_limit).toBeGreaterThan(0);
  });

  test("never shows descriptions, which may hold prompt injections", async () => {
    const reply = await search(await tokenFor(), { ...everything, include_closed: "true" });
    expect(JSON.stringify(reply.body)).not.toMatch(/IMPORTANT|cooked fresh/);
  });

  test("measures delivery time from the user's own location", async () => {
    const token = await tokenFor();
    const [r001] = await db.select().from(restaurants).where(eq(restaurants.id, "R001"));
    await request("PATCH", "/api/me", { address: "Next door", lat: r001!.lat, lng: r001!.lng }, token);
    const { body } = await search(token, everything);
    expect(body.applied.delivery_from_city_centre).toBe(false);
    expect(body.restaurants.find((restaurant: any) => restaurant.id === "R001").travel_minutes).toBe(0);
  });

  test.each([
    { max_prise: 300 }, { max_price: "cheap" }, { max_price: "" }, { max_spice: 9 }, { min_spice: 4, max_spice: 2 },
    { avoid_allergens: "fish" }, { diet: "keto" }, { sort: "name" }, { include_closed: "maybe" }, { limit: 0 },
  ] as Record<string, string | number>[])("refuses %j", async (query) => {
    const reply = await search(await tokenFor(), query);
    expect(reply).toMatchObject({ status: 400, body: { error: { code: "INVALID_INPUT" } } });
  });
});

describe("menu", () => {
  const menu = (id: string, token?: string) => request("GET", `/api/restaurants/${id}/menu`, undefined, token);

  test("shows all 25 dishes and explains each unsuitable one", async () => {
    const { status, body } = await menu("R001", await tokenFor({ diet: "veg", allergens: ["tree_nut"] }));
    expect(status).toBe(200);
    expect(body.restaurant).toMatchObject({ id: "R001", hours: "10:00-23:00", is_open: true, delivers_to_you: true });
    expect(body.dishes).toHaveLength(25);

    const byId = new Map<string, any>(body.dishes.map((dish: any) => [dish.id, dish]));
    expect(byId.get("D0001")).toMatchObject({ name: "Mysore Masala Dosa", price: 343, suitable: true, problems: [] });
    expect(byId.get("D0001").eta_minutes).toBe(10 + body.restaurant.travel_minutes);
    expect(byId.get("D0002")).toMatchObject({ suitable: false, problems: [{ code: "DIET_CONFLICT" }] });
    expect(byId.get("D0003")).toMatchObject({ suitable: false, problems: [{ code: "ALLERGEN_CONFLICT" }] });
    expect(byId.get("D0003").problems[0].message).toContain("tree_nut");
  });

  test("marks unknown allergens and sold-out dishes", async () => {
    const token = await tokenFor({ allergens: ["egg"] });
    await withDish("D0001", { allergens: null, isAvailable: false }, async () => {
      const dish = (await menu("r001", token)).body.dishes[0];
      expect(dish).toMatchObject({ id: "D0001", allergens: null, suitable: false });
      expect(dish.problems.map((problem: any) => problem.code)).toEqual(["DISH_UNAVAILABLE", "ALLERGEN_UNKNOWN"]);
    });
  });

  test("a restaurant in another city can be read but does not deliver", async () => {
    const { body } = await menu("R001", await tokenFor({ city: "Delhi" }));
    expect(body.restaurant).toMatchObject({ delivers_to_you: false, travel_minutes: null });
    expect(body.dishes[0].eta_minutes).toBeNull();
  });

  test("a closed restaurant is marked closed", async () => {
    const [closed] = await db.select().from(restaurants).where(eq(restaurants.id, "R013"));
    expect(closed!.isOpen).toBe(false);
    expect((await menu("R013", await tokenFor())).body.restaurant.is_open).toBe(false);
  });

  test("needs a real restaurant and a token", async () => {
    expect(await menu("R999", await tokenFor())).toMatchObject({
      status: 404, body: { error: { code: "RESTAURANT_NOT_FOUND" } },
    });
    expect((await menu("R001")).status).toBe(401);
  });
});
