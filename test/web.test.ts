import { expect, test } from "vitest";
import { startApi } from "./helpers.ts";

const { url } = startApi();
const FORM = {
  password: "long enough", diet: "veg", allergens: ["peanut"], no_allergies: "", city: "Pune", address: "1 Test Lane", budget: "",
};

/** A request as Twiggy's own page would send it, unless `site` says otherwise. */
async function send(method: string, path: string, { body, cookie = "", site = "same-origin" }: { body?: object; cookie?: string; site?: string } = {}) {
  const response = await fetch(url(path), {
    method, headers: { "content-type": "application/json", "sec-fetch-site": site, cookie }, body: body && JSON.stringify(body),
  });
  const text = await response.text();
  const set = response.headers.get("set-cookie") ?? "";
  return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : text, set, cookie: set.split(";")[0]! };
}

test("signing up opens a session that scripts can't read, and logging out ends it", async () => {
  const opened = await send("POST", "/api/session/signup", { body: { ...FORM, email: "web@example.com" } });
  expect(opened.status).toBe(200);
  expect(opened.set).toMatch(/HttpOnly/i);
  expect(opened.set).toMatch(/SameSite=Strict/i);
  expect(JSON.stringify(opened.body)).not.toContain("twg_");
  const { cookie } = opened;
  expect((await send("GET", "/api/session", { cookie })).body.user).toMatchObject({ email: "web@example.com", allergens: ["peanut"] });
  expect((await send("GET", "/api/cart", { cookie })).status).toBe(200);

  expect((await send("POST", "/api/session/logout", { cookie })).status).toBe(204);
  expect((await send("GET", "/api/session", { cookie })).body).toEqual({ user: null });
  expect((await send("GET", "/api/cart", { cookie })).status).toBe(401);

  expect((await send("POST", "/api/session/login", { body: { email: "web@example.com", password: "wrong" } })).status).toBe(401);
  expect((await send("POST", "/api/session/login", { body: { email: "web@example.com", password: "long enough" } })).status).toBe(200);
});

test("another website can't use the session, and /mcp never takes it", async () => {
  const { cookie } = await send("POST", "/api/session/signup", { body: { ...FORM, email: "other@example.com" } });
  for (const site of ["cross-site", "same-site", "none"]) {
    expect((await send("POST", "/api/cart/items", { cookie, site, body: { dish_id: "D0001" } })).status).toBe(401);
    expect((await send("POST", "/api/session/login", { site, body: { email: "other@example.com", password: "long enough" } })).status).toBe(403);
  }
  expect((await send("POST", "/mcp", { cookie, body: {} })).status).toBe(401);
});

test("signing up needs an answer about allergies", async () => {
  const { status, body } = await send("POST", "/api/session/signup", { body: { ...FORM, email: "none@example.com", allergens: [] } });
  expect(status).toBe(400);
  expect(body.error.message).toContain("allergies");
  expect((await send("GET", "/api/session")).body).toEqual({ user: null });
});
