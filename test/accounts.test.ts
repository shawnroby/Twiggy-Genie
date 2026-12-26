import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { apiTokens, users } from "../src/db/schema.ts";
import { startApi } from "./helpers.ts";

const { db, request } = startApi();
// Limits are per app, so the sign-up tests below get their own.
const second = startApi();
const locked = startApi({ evalTokensEnabled: false });

const testProfile = { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 };
let count = 0;
const newUser = (extra = {}) => ({
  email: `user${++count}@example.com`,
  password: "correct horse",
  diet: "veg",
  allergens: [],
  city: "Pune",
  ...extra,
});

async function testToken(profile: object = testProfile): Promise<string> {
  const { status, body } = await request("POST", "/api/eval/token", profile);
  expect(status).toBe(200);
  return body.token;
}

describe("test token", () => {
  test("returns only a token, which works and carries the profile", async () => {
    const { body } = await request("POST", "/api/eval/token", testProfile);
    expect(Object.keys(body)).toEqual(["token"]);
    const me = await request("GET", "/api/me", undefined, body.token);
    expect(me.body).toMatchObject({ ...testProfile, email: null, address: null });
    expect(me.body.delivery_point).toEqual({ lat: 12.9716, lng: 77.5946, source: "city_centre" });
  });

  test("makes a new user every time", async () => {
    const ids = await Promise.all(
      [1, 2].map(async () => (await request("GET", "/api/me", undefined, await testToken())).body.id),
    );
    expect(ids[0]).not.toBe(ids[1]);
  });

  test.each(["veg", "jain", "eggetarian", "nonveg"])("accepts the diet %s, with no budget", async (diet) => {
    const token = await testToken({ diet, allergens: [], city: "Delhi" });
    expect((await request("GET", "/api/me", undefined, token)).body).toMatchObject({ diet, allergens: [], budget: null });
  });

  test("understands common names and removes repeats", async () => {
    const token = await testToken({ diet: "Non-Veg", allergens: ["Peanuts", "groundnut", "Tree Nuts"], city: "bangalore" });
    expect((await request("GET", "/api/me", undefined, token)).body).toMatchObject({
      diet: "nonveg",
      allergens: ["peanut", "tree_nut"],
      city: "Bengaluru",
    });
  });

  test.each([
    ["an unknown allergen", { allergens: ["peanut", "fish"] }, "allergens.1", "shellfish"],
    ["an unknown diet", { diet: "keto" }, "diet", "jain"],
    ["an unknown city", { city: "Kolkata" }, "city", "Hyderabad"],
    ["missing allergens", { allergens: undefined }, "allergens", ""],
    ["a zero budget", { budget: 0 }, "budget", ""],
    ["a budget in text", { budget: "500" }, "budget", ""],
  ])("refuses %s and names the field", async (_name, change, field, hint) => {
    const { status, body } = await request("POST", "/api/eval/token", { ...testProfile, ...change });
    expect(status).toBe(400);
    expect(body.error.code).toBe("INVALID_INPUT");
    expect(body.error.details.fields).toHaveLength(1);
    expect(body.error.details.fields[0].field).toBe(field);
    expect(body.error.message).toContain(hint);
  });

  test("can be switched off", async () => {
    expect((await locked.request("POST", "/api/eval/token", testProfile)).status).toBe(401);
  });

  test("lasts 24 hours, and only its hash is stored", async () => {
    const token = await testToken();
    const me = await request("GET", "/api/me", undefined, token);
    const rows = await db.select().from(apiTokens).where(eq(apiTokens.userId, me.body.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tokenHash).toHaveLength(32);
    expect(rows[0]!.tokenHash.toString()).not.toContain(token);
    const hours = (rows[0]!.expiresAt.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24);
  });
});

describe("sign-up and login", () => {
  test("signs up, logs in with any letter case, and never returns the password", async () => {
    const user = newUser({ address: "12 MG Road", lat: 18.52, lng: 73.85, budget: 349.5 });
    const created = await request("POST", "/api/auth/signup", user);
    expect(created.status).toBe(201);
    expect(created.body.user).toMatchObject({ email: user.email, budget: 349.5, address: "12 MG Road" });
    expect(created.body.user.delivery_point).toEqual({ lat: 18.52, lng: 73.85, source: "profile" });

    const login = await request("POST", "/api/auth/login", { email: user.email.toUpperCase(), password: user.password });
    expect(login.status).toBe(200);
    expect(login.body.token).not.toBe(created.body.token);
    expect(JSON.stringify([created.body, login.body])).not.toMatch(/password|scrypt|correct horse/);

    const [stored] = await db.select().from(users).where(eq(users.id, created.body.user.id));
    expect(stored!.passwordHash).toMatch(/^scrypt\$/);
  });

  test("gives the same answer for a wrong password and an unknown email", async () => {
    const user = newUser();
    await request("POST", "/api/auth/signup", user);
    const wrong = await request("POST", "/api/auth/login", { email: user.email, password: "wrong horse" });
    const unknown = await request("POST", "/api/auth/login", { email: "nobody@example.com", password: "wrong horse" });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe("WRONG_LOGIN");
    expect(unknown).toMatchObject({ status: 401, body: wrong.body });
  });

  test("two sign-ups at once with one email make one account", async () => {
    const user = newUser();
    const replies = await Promise.all([
      request("POST", "/api/auth/signup", user),
      request("POST", "/api/auth/signup", { ...user, email: user.email.toUpperCase() }),
    ]);
    expect(replies.map((reply) => reply.status).sort()).toEqual([201, 409]);
    expect(replies.find((reply) => reply.status === 409)!.body.error.code).toBe("EMAIL_TAKEN");
  });

  test.each([
    ["a short password", { password: "short" }],
    ["a bad email", { email: "nope" }],
    ["missing allergens", { allergens: undefined }],
    ["a misspelt field", { alergens: ["egg"] }],
    ["one coordinate", { lat: 18.5 }],
    ["coordinates in another city", { lat: 28.6, lng: 77.2 }],
  ])("refuses %s", async (_name, change) => {
    expect((await second.request("POST", "/api/auth/signup", newUser(change))).status).toBe(400);
  });

  test("logout ends that token only", async () => {
    const user = newUser();
    const first = (await second.request("POST", "/api/auth/signup", user)).body.token;
    const other = (await second.request("POST", "/api/auth/login", user)).body.token;
    expect((await second.request("POST", "/api/auth/logout", undefined, first)).status).toBe(204);
    expect((await second.request("GET", "/api/me", undefined, first)).status).toBe(401);
    expect((await second.request("GET", "/api/me", undefined, other)).status).toBe(200);
  });

  test("limits repeated login attempts", async () => {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 21; attempt++) {
      statuses.push((await locked.request("POST", "/api/auth/login", {})).status);
    }
    expect(statuses.slice(0, 20).every((status) => status === 400)).toBe(true);
    expect(statuses[20]).toBe(429);
  });
});

describe("tokens", () => {
  test.each([undefined, "nonsense"])("refuses the token %s", async (token) => {
    const { status, body, headers } = await request("GET", "/api/me", undefined, token);
    expect(status).toBe(401);
    expect(body.error.code).toBe("UNAUTHENTICATED");
    expect(headers.get("www-authenticate")).toBe("Bearer");
  });

  test("refuses an expired token", async () => {
    const token = await testToken();
    const { id } = (await request("GET", "/api/me", undefined, token)).body;
    await db.update(apiTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(apiTokens.userId, id));
    expect((await request("GET", "/api/me", undefined, token)).status).toBe(401);
  });
});

describe("profile", () => {
  test("changes only what is sent, and only for this user", async () => {
    const [mine, theirs] = [await testToken(), await testToken()];
    const changed = await request("PATCH", "/api/me", { allergens: ["egg", "soy"], budget: null }, mine);
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({ diet: "veg", allergens: ["egg", "soy"], budget: null, city: "Bengaluru" });
    expect((await request("GET", "/api/me", undefined, theirs)).body).toMatchObject(testProfile);
  });

  test("a new city or address drops the old location", async () => {
    const token = await testToken();
    const place = { address: "12 MG Road", lat: 12.97, lng: 77.6 };
    expect((await request("PATCH", "/api/me", place, token)).body.delivery_point.source).toBe("profile");

    const moved = await request("PATCH", "/api/me", { address: "9 Church Street" }, token);
    expect(moved.body).toMatchObject({ address: "9 Church Street", delivery_point: { source: "city_centre" } });

    await request("PATCH", "/api/me", place, token);
    const newCity = await request("PATCH", "/api/me", { city: "Chennai" }, token);
    expect(newCity.body).toMatchObject({ address: null, delivery_point: { lat: 13.0827, source: "city_centre" } });
  });

  test("two changes at once are both kept", async () => {
    const token = await testToken();
    await Promise.all([
      request("PATCH", "/api/me", { diet: "jain" }, token),
      request("PATCH", "/api/me", { allergens: ["gluten"] }, token),
    ]);
    expect((await request("GET", "/api/me", undefined, token)).body).toMatchObject({ diet: "jain", allergens: ["gluten"] });
  });

  test.each([{ alergens: ["egg"] }, { allergens: null }, { lat: 12.9 }, { lat: 19, lng: 72.8 }])(
    "refuses %j and changes nothing",
    async (change) => {
      const token = await testToken();
      expect((await request("PATCH", "/api/me", change, token)).status).toBe(400);
      expect((await request("GET", "/api/me", undefined, token)).body).toMatchObject(testProfile);
    },
  );
});

describe("errors", () => {
  test("broken JSON, no body and unknown routes use the shared shape", async () => {
    const broken = await request("POST", "/api/eval/token", "{");
    expect(broken).toMatchObject({ status: 400, body: { error: { code: "INVALID_JSON", details: {} } } });
    expect((await request("POST", "/api/eval/token")).body.error.code).toBe("INVALID_INPUT");
    expect(await request("GET", "/nowhere")).toMatchObject({ status: 404, body: { error: { code: "NOT_FOUND" } } });
  });
});
