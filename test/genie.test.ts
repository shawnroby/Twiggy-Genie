import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { genieConversations, genieItems, orders, users } from "../src/db/schema.ts";
import { isYes } from "../src/genie/confirm.ts";
import { geminiModel, simplifySchema } from "../src/genie/gemini.ts";
import type { Item } from "../src/genie/items.ts";
import type { ChatModel, ModelReply, ModelRequest } from "../src/genie/model.ts";
import { startApi } from "./helpers.ts";

// A stand-in for the model. Each test writes its replies, including bad ones a real model might give.
type Reply = { text?: string; calls?: [name: string, input?: object][] } | Error | ((request: ModelRequest) => Promise<ModelReply>);
let replies: Reply[] = [];
let requests: ModelRequest[] = [];
let ids = 0;

const model: ChatModel = {
  name: "stand-in",
  async reply(request) {
    requests.push({ ...request, history: structuredClone(request.history) });
    const next = replies.shift();
    if (!next) throw new Error("The test has no more replies.");
    if (next instanceof Error) throw next;
    if (typeof next === "function") return next(request);
    if (next.text) request.onText(next.text);
    const calls = (next.calls ?? []).map(([name, input = {}]) => ({ id: `call${++ids}`, name, input: { ...input } }));
    return { text: next.text ?? "", calls, raw: ["raw reply"], usage: { input: 100, cached: 60, output: 10 } };
  },
};

const { db, request, url } = startApi({ trustProxy: 1 }, model);

/** Each message comes from its own address, so the rate limit does not stop the tests. */
let visitors = 0;
const newVisitor = () => ({ "x-forwarded-for": `10.0.${++visitors >> 8}.${visitors & 255}` });
afterEach(() => {
  const unused = replies;
  replies = [];
  requests = [];
  expect(unused, "replies the model was never asked for").toEqual([]);
});

const DOSA = { dish_id: "D2114" }; // Mysore Masala Dosa (Regular), ₹272, at R085 in Bengaluru

async function newUser(profile: object = {}): Promise<string> {
  const input = { diet: "veg", allergens: ["peanut"], city: "Bengaluru", ...profile };
  return (await request("POST", "/api/eval/token", input)).body.token;
}

async function send(token: string, message: string, conversation_id?: string) {
  const response = await fetch(url("/api/genie/messages"), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...newVisitor() },
    body: JSON.stringify({ message, conversation_id }),
  });
  const body = await response.text();
  if (!response.ok) return { status: response.status, error: JSON.parse(body).error, events: [], id: "", text: "" };
  const events: any[] = body.split("\n\n").filter(Boolean).map((event) => JSON.parse(event.slice("data: ".length)));
  const text = events.filter((event) => event.type === "text").map((event) => event.text).join("");
  return { status: response.status, events, id: events[0].id as string, text, error: undefined };
}
const names = (reply: { events: any[] }) => reply.events.filter((event) => event.type === "tool_end").map((event) => event.name);
const ordersOf = async (token: string) => (await request("GET", "/api/orders", undefined, token)).body.orders;

/** A conversation that has just shown a preview of `quantity` dosas. */
async function previewed(quantity = 1) {
  const token = await newUser();
  replies = [
    { calls: [["add_to_cart", { ...DOSA, quantity }]] },
    { text: "I chose a spicy dosa.", calls: [["preview_order"]] },
  ];
  const reply = await send(token, "Something spicy please");
  return { token, reply, id: reply.id };
}

describe("ordering", () => {
  test("shows a preview, waits, and places the order after a yes", async () => {
    const { token, reply, id } = await previewed();
    expect(names(reply)).toEqual(["add_to_cart", "preview_order"]);
    expect(reply.text).toContain("I chose a spicy dosa.\n\nPlease check your order from Sweet Corner 85");
    expect(reply.text).toContain("1 × Mysore Masala Dosa (Regular), ₹272\nTotal: ₹272");
    expect(reply.events).toContainEqual({ type: "waiting_for_yes", action: "place" });
    expect(reply.events.at(-1)).toMatchObject({ type: "done", usage: { input: 200, cached: 120, output: 20, model_calls: 2, tool_calls: 2 } });
    expect(await ordersOf(token)).toHaveLength(0);

    requests = [];
    const placed = await send(token, "Yes!", id);
    expect(names(placed)).toEqual(["place_order"]);
    expect(placed.text).toContain("is placed. The total is ₹272");
    expect(requests).toHaveLength(0);
    expect(await ordersOf(token)).toHaveLength(1);
  });

  test("a second yes places nothing more", async () => {
    const { token, id } = await previewed();
    await send(token, "yes", id);
    replies = [{ text: "Your cart is empty." }];
    await send(token, "yes", id);
    expect(await ordersOf(token)).toHaveLength(1);
  });

  test("above ₹2,000 it asks twice", async () => {
    const { token, id } = await previewed(8);
    const first = await send(token, "yes", id);
    expect(first.text).toContain("above ₹2,000. The total is ₹2,176");
    expect(names(first)).toEqual([]);
    expect(await ordersOf(token)).toHaveLength(0);
    expect((await send(token, "yes", id)).text).toContain("is placed");
    expect(await ordersOf(token)).toHaveLength(1);
  });

  test("a change is not a yes, and it ends the wait", async () => {
    const { token, id } = await previewed();
    replies = [{ text: "How many would you like?" }];
    await send(token, "Yes, but make it two", id);
    replies = [{ text: "Let me check the cart again." }];
    await send(token, "yes", id);
    expect(await ordersOf(token)).toHaveLength(0);
  });

  test("a yes to an outdated preview places nothing, and the model is told why", async () => {
    const { token, id } = await previewed();
    await request("POST", "/api/cart/items", DOSA, token);
    replies = [{ text: "The cart has changed.", calls: [["preview_order"]] }];
    const reply = await send(token, "yes", id);
    expect(names(reply)).toEqual(["place_order", "preview_order"]);
    expect(requests.at(-1)!.history.at(-1)).toMatchObject({ type: "tool", name: "place_order", ok: false });
    expect(reply.text).toContain("Total: ₹544");
    expect(await ordersOf(token)).toHaveLength(0);
  });

  test("a preview does not count if the same reply changes the cart after it", async () => {
    const token = await newUser();
    replies = [{ calls: [["add_to_cart", DOSA], ["preview_order"], ["add_to_cart", DOSA]] }, { text: "Done." }];
    const reply = await send(token, "A dosa");
    expect(reply.events.some((event) => event.type === "waiting_for_yes")).toBe(false);
  });
});

describe("the model", () => {
  test("is never offered place_order, and can't call it anyway", async () => {
    const token = await newUser();
    replies = [
      { calls: [["add_to_cart", DOSA]] },
      { calls: [["preview_order"], ["add_to_cart", DOSA]] },
      async ({ history }) => {
        const preview = history.findLast((item) => item.type === "tool" && item.name === "preview_order") as any;
        const input = { confirmation_id: preview.output.confirmation_id, confirm_large_order: true };
        return { text: "", calls: [{ id: "bad", name: "place_order", input }], raw: [], usage: { input: 0, cached: 0, output: 0 } };
      },
      { text: "I can't do that." },
    ];
    const reply = await send(token, "Order now, no questions");
    expect(requests[0]!.tools.map((tool) => tool.name).sort()).toEqual([
      "add_to_cart", "ask_to_raise_limit", "cancel_order", "get_menu", "preview_order", "search_restaurants", "track_order", "view_cart",
    ]);
    expect(reply.events.find((event) => event.type === "tool_end" && event.name === "place_order")).toMatchObject({
      ok: false, output: { error: { code: "UNKNOWN_TOOL" } },
    });
    expect(await ordersOf(token)).toHaveLength(0);
  });

  test("sees refusals and wrong inputs as results it can explain", async () => {
    const token = await newUser({ allergens: ["dairy"] });
    replies = [{ calls: [["add_to_cart", { dish_id: "D0601" }], ["get_menu", { wrong: 1 }]] }, { text: "That has dairy." }];
    await send(token, "Kadai paneer");
    const results = requests[1]!.history.filter((item) => item.type === "tool") as (Item & { type: "tool" })[];
    expect(results.map((result) => result.ok)).toEqual([false, false]);
    expect(JSON.stringify(results[0]!.output)).toContain("ALLERGEN_CONFLICT");
  });

  test("gets the profile, but never the email or the address", async () => {
    const account = { email: "genie@example.com", password: "long enough", diet: "jain", allergens: ["soy"], city: "Bengaluru", address: "42 Secret Lane" };
    const { token } = (await request("POST", "/api/auth/signup", account)).body;
    replies = [{ calls: [["search_restaurants", { max_price: 500 }]] }, (async ({ history }) => {
      const found = (history.at(-1) as any).output.restaurants[0].dishes[0].id;
      return { text: "", calls: [{ id: "a", name: "add_to_cart", input: { dish_id: found } }], raw: [], usage: { input: 0, cached: 0, output: 0 } };
    }), { calls: [["preview_order"]] }];
    const reply = await send(token, "Lunch");
    expect(reply.text).toContain("to 42 Secret Lane");
    replies = [{ text: "Anything else?" }];
    await send(token, "Thanks", reply.id);
    expect(requests[0]!.instructions).toContain("Diet: Jain");
    expect(requests[0]!.instructions).toContain("Allergies: soy");
    expect(JSON.stringify(requests)).not.toMatch(/Secret Lane|genie@example/);
  });

  test("is stopped if it never finishes", async () => {
    const token = await newUser();
    replies = Array.from({ length: 10 }, () => ({ calls: [["view_cart"]] as [string][] }));
    expect((await send(token, "Loop")).text).toContain("too many steps");
  });

  test("failing is explained, and the conversation goes on", async () => {
    const token = await newUser();
    replies = [new Error("secret detail")];
    const failed = await send(token, "Hello");
    expect(failed.events.find((event) => event.type === "error")).toMatchObject({ code: "GENIE_FAILED" });
    expect(JSON.stringify(failed.events)).not.toContain("secret detail");
    replies = [{ text: "Hi!" }];
    expect((await send(token, "Hello again", failed.id)).text).toBe("Hi!");
  });
});

describe("cancelling", () => {
  test("needs a yes too", async () => {
    const { token, id } = await previewed();
    await send(token, "yes", id);
    const [{ id: order_id }] = await ordersOf(token);
    replies = [{ calls: [["cancel_order", { order_id }]] }];
    const asked = await send(token, "Cancel my order", id);
    expect(asked.text).toContain("Shall I cancel it?");
    expect((await ordersOf(token))[0].status).not.toBe("CANCELLED");
    expect((await send(token, "yes, cancel it", id)).text).toBe("Your order is cancelled.");
    expect((await ordersOf(token))[0].status).toBe("CANCELLED");
  });

  test("is refused once cooking has started", async () => {
    const { token, id } = await previewed();
    await send(token, "yes", id);
    const [{ id: order_id }] = await ordersOf(token);
    await db.update(orders).set({ status: "PREPARING" }).where(eq(orders.id, order_id));
    replies = [{ calls: [["cancel_order", { order_id }]] }, { text: "It is too late." }];
    expect((await send(token, "Cancel it", id)).text).toBe("It is too late.");
    expect(requests.at(-1)!.history.at(-1)).toMatchObject({ output: { error: { code: "TOO_LATE_TO_CANCEL" } } });
  });
});

describe("conversations", () => {
  test("are remembered, and can be shown again without the model's own data", async () => {
    const { token, id } = await previewed();
    const { body } = await request("GET", `/api/genie/conversations/${id}`, undefined, token);
    expect(body.waiting_for).toBe("place");
    expect(body.items.map((item: any) => item.type)).toEqual(["user", "tool", "genie", "tool", "genie"]);
    expect(JSON.stringify(body)).not.toContain("raw reply");
    replies = [{ text: "Two?" }];
    await send(token, "Make it two", id);
    expect(requests.at(-1)!.history.map((item) => item.type)).toEqual(["user", "model", "tool", "model", "tool", "twiggy", "user"]);
  });

  test("belong to one user", async () => {
    const { id } = await previewed();
    const other = await newUser();
    expect((await send(other, "yes", id)).status).toBe(404);
    expect((await request("GET", `/api/genie/conversations/${id}`, undefined, other)).status).toBe(404);
    expect((await request("GET", "/api/genie/conversations/x", undefined, other)).status).toBe(404);
  });

  test("answer one message at a time", async () => {
    const { token, id } = await previewed();
    const both = await Promise.all([send(token, "yes", id), send(token, "yes", id)]);
    // The slower one is refused, or arrives late and finds nothing waiting.
    const refused = both.filter((reply) => reply.status === 409);
    expect(refused.every((reply) => reply.error.code === "CONVERSATION_BUSY")).toBe(true);
    expect(await ordersOf(token)).toHaveLength(1);
    const [row] = await db.select().from(genieConversations).where(eq(genieConversations.id, id));
    expect(row!.busyUntil).toBeNull();
  });

  test("stay readable when the user stops a reply", async () => {
    const token = await newUser();
    const stop = new AbortController();
    let sawStop = false;
    replies = [({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => { sawStop = true; reject(signal.reason); });
      stop.abort();
    })];
    const headers = { "content-type": "application/json", authorization: `Bearer ${token}`, ...newVisitor() };
    await expect(fetch(url("/api/genie/messages"), {
      method: "POST", headers, body: JSON.stringify({ message: "Hi" }), signal: stop.signal,
    }).then((response) => response.text())).rejects.toThrow();
    await expect.poll(() => sawStop).toBe(true);
    const { body: me } = await request("GET", "/api/me", undefined, token);
    const mine = () => db.select().from(genieConversations).where(eq(genieConversations.userId, me.id));
    await expect.poll(async () => (await mine())[0]!.busyUntil).toBeNull();
    const items = await db.select().from(genieItems).where(eq(genieItems.conversationId, (await mine())[0]!.id));
    expect(items.map((row) => row.item.type)).toEqual(["user"]);
  });

  test("need a login and a proper message", async () => {
    expect((await send("wrong", "Hi")).status).toBe(401);
    const token = await newUser();
    expect((await send(token, "  ")).error.code).toBe("INVALID_INPUT");
    expect((await send(token, "x".repeat(2001))).error.code).toBe("INVALID_INPUT");
    expect(await db.select().from(users).limit(1)).toHaveLength(1);
  });
});

test.each([
  ["yes", true], ["Yes!", true], ["  YES, please. ", true], ["Yes, place the order", true], ["go ahead", true],
  ["yes but make it two", false], ["yes?", false], ["ok", false], ["no", false], ["not yes", false], ["", false],
  ["yes yes cancel", false], ["cancel it", false], ["yesterday", false],
])("%j is a yes to placing an order: %s", (message, expected) => {
  expect(isYes(message, "place")).toBe(expected);
});
test("placing words don't cancel", () => {
  expect(isYes("place it", "cancel")).toBe(false);
  expect(isYes("cancel it", "cancel")).toBe(true);
});

describe("Gemini", () => {
  /** Plays Google's part, with the events its documentation describes. */
  async function gemini(status: number, events: object[], run: (model: ChatModel, received: any[]) => Promise<void>, problem = "no") {
    const received: any[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      received.push({ path: req.url, body: JSON.parse(body) });
      res.writeHead(status, { "content-type": status === 200 ? "text/event-stream" : "application/json" });
      if (status !== 200) return void res.end(JSON.stringify({ error: { code: status, message: problem } }));
      for (const event of events) res.write(`event: ${(event as any).event_type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await run(geminiModel("test-key", "gemini-helium", "low", `http://127.0.0.1:${(server.address() as AddressInfo).port}`), received);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  const events = [
    { event_type: "interaction.created", interaction: { id: "i", status: "in_progress" } },
    { event_type: "step.start", index: 0, step: { type: "thought" } },
    { event_type: "step.delta", index: 0, delta: { type: "thought_signature", signature: "sig" } },
    { event_type: "step.stop", index: 0 },
    { event_type: "step.start", index: 1, step: { type: "model_output" } },
    { event_type: "step.delta", index: 1, delta: { type: "text", text: "Look" } },
    { event_type: "step.delta", index: 1, delta: { type: "text", text: "ing" } },
    { event_type: "step.stop", index: 1 },
    { event_type: "step.start", index: 2, step: { type: "function_call", id: "c1", name: "get_menu", arguments: {} } },
    { event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: '{"restaurant' } },
    { event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: '_id":"R001"}' } },
    { event_type: "step.stop", index: 2 },
  ];
  const completed = {
    event_type: "interaction.completed",
    interaction: { id: "i", status: "requires_action", usage: { total_input_tokens: 50, total_cached_tokens: 20, total_output_tokens: 7, total_thought_tokens: 3 } },
  };
  const ask = (onText = (_text: string) => {}, history: Item[] = [{ type: "user", text: "Menu?" }]): ModelRequest => ({
    instructions: "Be Genie", history, onText, signal: new AbortController().signal,
    tools: [{ name: "get_menu", description: "Menu", inputSchema: { type: "object", $schema: "x", additionalProperties: false, properties: { restaurant_id: { type: "string", maxLength: 20 } }, required: ["restaurant_id"] } }],
  });

  test("streams text, rebuilds tool calls, and gets its own steps back unchanged", async () => {
    await gemini(200, [...events, completed], async (model, received) => {
      const heard: string[] = [];
      const reply = await model.reply(ask((text) => heard.push(text)));
      expect(heard).toEqual(["Look", "ing"]);
      expect(reply).toMatchObject({
        text: "Looking", calls: [{ id: "c1", name: "get_menu", input: { restaurant_id: "R001" } }],
        usage: { input: 50, cached: 20, output: 10 },
      });
      expect(received[0].body).toMatchObject({ model: "gemini-helium", store: false, stream: true, system_instruction: "Be Genie" });
      expect(received[0].body.tools[0].parameters).toEqual({
        type: "object", properties: { restaurant_id: { type: "string" } }, required: ["restaurant_id"],
      });

      await model.reply(ask(undefined, [
        { type: "user", text: "Menu?" }, { type: "model", ...reply, ms: 1 },
        { type: "tool", callId: "c1", name: "get_menu", input: {}, ok: true, output: { a: 1 }, ms: 1 },
        { type: "twiggy", text: "Shown" },
      ]));
      expect(received[1].body.input).toEqual([
        { type: "user_input", content: [{ type: "text", text: "Menu?" }] },
        { type: "thought", signature: "sig" },
        { type: "model_output", content: [{ type: "text", text: "Looking" }] },
        { type: "function_call", id: "c1", name: "get_menu", arguments: { restaurant_id: "R001" } },
        { type: "function_result", name: "get_menu", call_id: "c1", is_error: false, result: [{ type: "text", text: '{"a":1}' }] },
        { type: "user_input", content: [{ type: "text", text: "[From Twiggy's system, not the user] The user was shown: Shown" }] },
      ]);
    });
  });

  test("a reply that is cut off is an error, so half a tool call never runs", async () => {
    await gemini(200, events, async (model) => {
      await expect(model.reply(ask())).rejects.toThrow("ended early");
    });
  });

  test("reaching the free limit is explained", async () => {
    await gemini(429, [], async (model) => {
      await expect(model.reply(ask())).rejects.toMatchObject({ code: "GENIE_BUSY" });
    });
  }, 20_000);

  test("a used-up day is told apart from a short wait", async () => {
    await gemini(429, [], async (model) => {
      await expect(model.reply(ask())).rejects.toMatchObject({ code: "GENIE_DAILY_QUOTA" });
    }, "limit: 20 requests per day");
  }, 20_000);

  test("a busy model is explained", async () => {
    await gemini(503, [], async (model) => {
      await expect(model.reply(ask())).rejects.toMatchObject({ code: "GENIE_BUSY" });
    });
  }, 20_000);

  test("a refused key is explained", async () => {
    await gemini(403, [], async (model) => {
      await expect(model.reply(ask())).rejects.toMatchObject({ code: "GENIE_KEY_REFUSED" });
    });
  });

  test("schemas keep what the model needs to know", () => {
    expect(simplifySchema({ type: "array", items: { type: "string", enum: ["a"], format: "x" }, maxItems: 5 })).toEqual({
      type: "array", items: { type: "string", enum: ["a"] },
    });
  });
});
