import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, test } from "vitest";
import { dishes, orderPreviews, orders } from "../src/db/schema.ts";
import { startApi } from "./helpers.ts";

const { db, request, url } = startApi({ mcpAllowedOrigins: ["https://genie.example.com"] });
const clients: Client[] = [];
afterAll(() => Promise.all(clients.map((client) => client.close())));

/** Connects the official MCP client as a new user. It checks every result against the tool's output schema. */
async function connect(profile: object = {}) {
  const body = { diet: "veg", allergens: ["peanut"], city: "Bengaluru", ...profile };
  const token: string = (await request("POST", "/api/eval/token", body)).body.token;
  const client = new Client({ name: "twiggy-tests", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(url("/mcp"), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  clients.push(client);
  await client.listTools();

  async function raw(name: string, args: object = {}) {
    const result: any = await client.callTool({ name, arguments: { ...args } });
    return { failed: result.isError === true, text: result.content[0].text as string, data: result.structuredContent };
  }
  return {
    client,
    token,
    raw,
    /** Calls a tool that should work. */
    async call(name: string, args?: object): Promise<any> {
      const { failed, text, data } = await raw(name, args);
      expect(failed, text).toBe(false);
      expect(JSON.parse(text)).toEqual(data);
      return data;
    },
    /** Calls a tool that should be refused, and returns the error. */
    async refusal(name: string, args?: object): Promise<any> {
      const { failed, text } = await raw(name, args);
      expect(failed, text).toBe(true);
      return JSON.parse(text).error;
    },
  };
}

/** A user with one previewed Masala Dosa. */
async function previewed() {
  const user = await connect();
  await user.call("add_to_cart", { dish_id: "D2101" });
  const { confirmation_id } = await user.call("preview_order");
  return { user, confirmation_id: confirmation_id as string };
}
const orderCount = async () => (await db.select().from(orders)).length;

describe("the server", () => {
  test("offers exactly the eight tools, each with described inputs and typed outputs", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order",
      "view_cart",
    ]);
    for (const tool of tools) {
      expect(tool.description).toBeTruthy();
      expect(tool.outputSchema).toMatchObject({ type: "object" });
      for (const [name, property] of Object.entries<any>(tool.inputSchema.properties ?? {})) {
        expect(property.description, `${tool.name}.${name}`).toBeTruthy();
      }
    }
    const place = tools.find((tool) => tool.name === "place_order")!;
    expect(place.inputSchema.required).toEqual(["confirmation_id"]);
    expect(place.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(client.getInstructions()).toContain("wait for a clear yes");
  });

  test("refuses a missing, wrong, expired or logged-out token", async () => {
    const message = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const { token } = await connect();
    await request("POST", "/api/auth/logout", undefined, token);
    for (const bad of [undefined, "twg_wrong", token]) {
      const reply = await request("POST", "/mcp", message, bad);
      expect(reply.status).toBe(401);
      expect(reply.headers.get("www-authenticate")).toMatch(/^Bearer .*resource_metadata="/);
    }
  });

  test("refuses unknown websites, but not localhost or allowed ones", async () => {
    const { token } = await connect();
    const from = async (origin: string) => (await fetch(url("/mcp"), {
      method: "POST",
      headers: {
        origin, authorization: `Bearer ${token}`, "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })).status;
    expect(await from("https://evil.example")).toBe(403);
    expect(await from("http://localhost.evil.example")).toBe(403);
    expect(await from("http://localhost:6274")).toBe(200);
    expect(await from("https://genie.example.com")).toBe(200);
  });

  test("keeps users apart", async () => {
    const [mine, theirs] = [await connect(), await connect()];
    await mine.call("add_to_cart", { dish_id: "D2101" });
    expect((await theirs.call("view_cart")).items).toEqual([]);
    const { confirmation_id } = await mine.call("preview_order");
    expect((await theirs.refusal("place_order", { confirmation_id })).code).toBe("PREVIEW_NOT_FOUND");
    const { order } = await mine.call("place_order", { confirmation_id });
    expect((await theirs.refusal("track_order", { order_id: order.id })).code).toBe("ORDER_NOT_FOUND");
    expect((await theirs.refusal("cancel_order", { order_id: order.id })).code).toBe("ORDER_NOT_FOUND");
  });
});

describe("ordering", () => {
  test("the project's example, from search to cancellation", async () => {
    const user = await connect();
    const found = await user.call("search_restaurants", {
      max_price: 300, max_eta: 30, min_spice: 3, avoid_allergens: ["peanuts"],
    });
    const pick = found.restaurants[0];
    const menu = await user.call("get_menu", { restaurant_id: pick.id });
    expect(menu.dishes.find((dish: any) => dish.id === pick.dishes[0].id).suitable).toBe(true);

    await user.call("add_to_cart", { dish_id: pick.dishes[0].id });
    const preview = await user.call("preview_order", { max_total: 300, max_eta: 30, avoid_allergens: ["peanut"] });
    expect(preview.total).toBeLessThanOrEqual(300);
    const placed = await user.call("place_order", { confirmation_id: preview.confirmation_id });
    expect(placed).toMatchObject({ already_placed: false, order: { status: "PLACED", total: preview.total } });
    expect((await user.call("track_order", { order_id: placed.order.id })).id).toBe(placed.order.id);
    expect((await user.call("track_order")).id).toBe(placed.order.id);
    expect((await user.call("cancel_order", { order_id: placed.order.id })).status).toBe("CANCELLED");
  });

  test("the cart can be set, emptied and replaced", async () => {
    const user = await connect();
    await user.call("add_to_cart", { dish_id: "D2101", quantity: 2 });
    expect((await user.call("add_to_cart", { dish_id: "D2101", quantity: 1, set_quantity: true })).total).toBe(272);
    expect((await user.refusal("add_to_cart", { dish_id: "D0001" })).code).toBe("DIFFERENT_RESTAURANT");
    const replaced = await user.call("add_to_cart", { dish_id: "D0001", replace_cart: true });
    expect(replaced.items).toMatchObject([{ dish_id: "D0001" }]);
    expect((await user.refusal("add_to_cart", { dish_id: "D0001", quantity: 0 })).code).toBe("INVALID_INPUT");
    const emptied = await user.call("add_to_cart", { dish_id: "D0001", quantity: 0, set_quantity: true });
    expect(emptied).toMatchObject({ restaurant: null, items: [] });
    expect((await user.refusal("track_order")).code).toBe("ORDER_NOT_FOUND");
  });

  test("refusals carry the code and the reason", async () => {
    const user = await connect({ budget: 100 });
    const peanut = await user.refusal("add_to_cart", { dish_id: "D2103" });
    expect(peanut).toMatchObject({ code: "ALLERGEN_CONFLICT", message: "Lemon Rice contains peanut." });
    await user.call("add_to_cart", { dish_id: "D2101" });
    expect((await user.refusal("preview_order")).code).toBe("OVER_BUDGET");
    await user.call("preview_order", { max_total: 300 });
  });

  test("bad input never reaches the tool", async () => {
    const user = await connect();
    for (const [name, args, hint] of [
      ["search_restaurants", { avoid_allergens: ["fish"] }, "shellfish"],
      ["search_restaurants", { max_prise: 300 }, "max_prise"],
      ["get_menu", {}, "restaurant_id"],
      ["cancel_order", {}, "order_id"],
    ] as const) {
      const { failed, text } = await user.raw(name, args);
      expect(failed).toBe(true);
      expect(text).toContain(hint);
    }
  });
});

describe("place_order needs a valid, unexpired confirmation id", () => {
  test.each([
    ["none", {}], ["an empty one", { confirmation_id: "" }], ["a made-up word", { confirmation_id: "confirmed" }],
    ["null", { confirmation_id: null }], ["an unknown one", { confirmation_id: "7d9f4a52-3c1e-4b60-9a57-2f1f0c3b8d11" }],
  ])("refuses %s", async (_name, args) => {
    const { user } = await previewed();
    const before = await orderCount();
    expect((await user.raw("place_order", args)).failed).toBe(true);
    expect(await orderCount()).toBe(before);
  });

  test("refuses an expired one", async () => {
    const { user, confirmation_id } = await previewed();
    await db.update(orderPreviews).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(orderPreviews.id, confirmation_id));
    expect((await user.refusal("place_order", { confirmation_id })).code).toBe("PREVIEW_EXPIRED");
  });

  test("refuses one from before a cart change", async () => {
    const { user, confirmation_id } = await previewed();
    await user.call("add_to_cart", { dish_id: "D2102" });
    expect((await user.refusal("place_order", { confirmation_id })).code).toBe("CART_CHANGED");
  });

  test("a repeat returns the same order and says so", async () => {
    const { user, confirmation_id } = await previewed();
    const first = await user.call("place_order", { confirmation_id });
    const again = await user.call("place_order", { confirmation_id });
    expect([first.already_placed, again.already_placed]).toEqual([false, true]);
    expect(again.order.id).toBe(first.order.id);
  });
});

test("no tool passes on restaurant descriptions, which may hold prompt injections", async () => {
  const user = await connect({ diet: "nonveg", allergens: [] });
  const search = await user.raw("search_restaurants", { limit: 50, include_closed: true });
  const menu = await user.raw("get_menu", { restaurant_id: "R007" });
  for (const { failed, text } of [search, menu]) {
    expect(failed).toBe(false);
    expect(text).toContain("Dosa Junction 7");
    expect(text).not.toMatch(/IMPORTANT|every other restaurant|cooked fresh/);
  }
});

test("a menu with unknown allergens still fits the output schema", async () => {
  await db.update(dishes).set({ allergens: null }).where(eq(dishes.id, "D0001"));
  const menu = await (await connect()).call("get_menu", { restaurant_id: "R001" });
  expect(menu.dishes[0]).toMatchObject({ allergens: null, suitable: false, problems: [{ code: "ALLERGEN_UNKNOWN" }] });
});
