import { createHash, randomBytes } from "node:crypto";
import {
  Client, StreamableHTTPClientTransport, UnauthorizedError, type OAuthClientProvider,
} from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { signUp, signUpInput } from "../src/accounts/accounts.ts";
import { loadConfig } from "../src/config.ts";
import { oauthClients, oauthCodes, oauthGrants, oauthRefreshTokens, users } from "../src/db/schema.ts";
import { allowsRedirect, checkedAddress, findClient, isPublicAddress, readDescription } from "../src/oauth/clients.ts";
import { startApi } from "./helpers.ts";

const { db, request, url } = startApi({ trustProxy: 1 });

/** Each request comes from its own address, so the rate limits don't stop the tests. */
let visitors = 0;
const newVisitor = () => ({ "x-forwarded-for": `10.0.${++visitors >> 8}.${visitors & 255}` });

const PASSWORD = "correct horse";
const CALLBACK = "http://localhost:4000/callback";
let count = 0;

async function newUser() {
  const email = `oauth${++count}@example.com`;
  const input = { email, password: PASSWORD, diet: "veg", allergens: ["peanut"], city: "Bengaluru" };
  const { user, token } = await signUp(db, signUpInput.parse(input));
  return { email, id: user.id, token };
}

async function register(metadata: object = {}) {
  const response = await fetch(url("/oauth/register"), {
    method: "POST",
    headers: { "content-type": "application/json", ...newVisitor() },
    body: JSON.stringify({ client_name: "Test app", redirect_uris: [CALLBACK], ...metadata }),
  });
  return { status: response.status, body: (await response.json()) as any };
}

async function post(path: string, fields: Record<string, string>, headers = newVisitor()) {
  const response = await fetch(url(path), {
    method: "POST", headers, body: new URLSearchParams(fields), redirect: "manual",
  });
  const text = await response.text();
  const location = response.headers.get("location");
  return {
    status: response.status,
    headers: response.headers,
    text,
    json: () => JSON.parse(text),
    returned: location ? new URL(location) : undefined,
  };
}

/** A registered app that is ready to ask for access. */
async function newApp(metadata?: object) {
  const client_id: string = (await register(metadata)).body.client_id;
  const code_verifier = randomBytes(32).toString("base64url");
  const ask = {
    client_id,
    redirect_uri: CALLBACK,
    response_type: "code",
    code_challenge: createHash("sha256").update(code_verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "a state",
    resource: url("/mcp").href,
  };
  return { client_id, code_verifier, ask };
}
type App = Awaited<ReturnType<typeof newApp>>;

const openPage = (fields: Record<string, string>) => fetch(url(`/oauth/authorize?${new URLSearchParams(fields)}`));
const allow = (app: App, email: string, password = PASSWORD) =>
  post("/oauth/authorize", { ...app.ask, email, password, decision: "allow" });

async function getCode(app: App, email: string): Promise<string> {
  return (await allow(app, email)).returned!.searchParams.get("code")!;
}
const exchange = (app: App, code: string, changes: Record<string, string> = {}) =>
  post("/oauth/token", {
    grant_type: "authorization_code", client_id: app.client_id, code, redirect_uri: CALLBACK,
    code_verifier: app.code_verifier, ...changes,
  });
const refresh = (app: App, refresh_token: string) =>
  post("/oauth/token", { grant_type: "refresh_token", client_id: app.client_id, refresh_token });

async function connected() {
  const user = await newUser();
  const app = await newApp();
  const tokens = (await exchange(app, await getCode(app, user.email))).json();
  return { user, app, tokens: tokens as { access_token: string; refresh_token: string } };
}

const mcpStatus = async (token?: string) => {
  const response = await fetch(url("/mcp"), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  await response.body?.cancel();
  return response.status;
};

describe("a real MCP client", () => {
  test("finds the sign-in by itself, and then acts for the user who signed in", async () => {
    const { email, token } = await newUser();
    const saved: { client?: any; tokens?: any; verifier?: string; page?: URL } = {};
    const provider: OAuthClientProvider = {
      redirectUrl: CALLBACK,
      clientMetadata: { client_name: "Twiggy tests", redirect_uris: [CALLBACK] },
      state: () => "client state",
      clientInformation: () => saved.client,
      saveClientInformation: (client) => void (saved.client = client),
      tokens: () => saved.tokens,
      saveTokens: (tokens) => void (saved.tokens = tokens),
      redirectToAuthorization: (page) => void (saved.page = page),
      saveCodeVerifier: (verifier) => void (saved.verifier = verifier),
      codeVerifier: () => saved.verifier!,
    };
    const connect = async () => {
      const client = new Client({ name: "twiggy-tests", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(url("/mcp"), { authProvider: provider });
      return { client, transport, done: client.connect(transport) };
    };

    const first = await connect();
    await expect(first.done).rejects.toThrow(UnauthorizedError);
    expect(saved.page!.pathname).toBe("/oauth/authorize");
    expect(saved.page!.searchParams.get("resource")).toBe(url("/mcp").href);

    const page = await (await fetch(saved.page!)).text();
    expect(page).toContain("Connect Twiggy tests to your Twiggy account");
    // Fill in the page's own form, as a browser would.
    const hidden = [...page.matchAll(/type="hidden" name="([^"]*)" value="([^"]*)"/g)].map(([, name, value]) => [name, value]);
    const { status, returned } = await post("/oauth/authorize", {
      ...Object.fromEntries(hidden), email, password: PASSWORD, decision: "allow",
    });
    expect(status).toBe(303);
    expect(returned!.searchParams.get("state")).toBe("client state");
    await first.transport.finishAuth(returned!.searchParams);

    const second = await connect();
    await second.done;
    const added = await second.client.callTool({ name: "add_to_cart", arguments: { dish_id: "D2101" } });
    expect(added.isError).not.toBe(true);
    await second.client.close();
    // The same account: the dish is in the cart that the normal login sees.
    const cart = await request("GET", "/api/cart", undefined, token);
    expect(JSON.stringify(cart.body)).toContain("D2101");
  });
});

describe("discovery", () => {
  test("a 401 from /mcp points at the metadata, which names the exact address", async () => {
    const { status, headers } = await request("POST", "/mcp", {});
    expect(status).toBe(401);
    const pointer = /resource_metadata="([^"]+)"/.exec(headers.get("www-authenticate")!)![1]!;
    const resource: any = await (await fetch(pointer)).json();
    expect(resource.resource).toBe(url("/mcp").href);
    expect((await request("GET", "/.well-known/oauth-protected-resource")).body).toEqual(resource);

    const issuer = resource.authorization_servers[0];
    const server: any = await (await fetch(`${issuer}/.well-known/oauth-authorization-server`)).json();
    expect(server).toMatchObject({
      issuer,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
    });
  });

  test("the REST API's 401 does not send people to the app sign-in", async () => {
    expect((await request("GET", "/api/me")).headers.get("www-authenticate")).toBe("Bearer");
  });

  test("PUBLIC_URL must be https, except on this computer", () => {
    const load = (PUBLIC_URL?: string) => loadConfig({ DATABASE_URL: "postgresql://x", PORT: "4000", PUBLIC_URL }).publicUrl;
    expect(load()).toBe("http://localhost:4000");
    expect(load("https://twiggy.example.com/")).toBe("https://twiggy.example.com");
    expect(load("http://localhost:3000")).toBe("http://localhost:3000");
    const onRender = { DATABASE_URL: "postgresql://x", RENDER_EXTERNAL_URL: "https://twiggy.onrender.com" };
    expect(loadConfig(onRender).publicUrl).toBe("https://twiggy.onrender.com");
    expect(loadConfig({ ...onRender, PUBLIC_URL: "https://a.example" }).publicUrl).toBe("https://a.example");
    for (const bad of ["http://twiggy.example.com", "http://localhost.example.com", "https://twiggy.example.com/mcp", "twiggy"]) {
      expect(() => load(bad), bad).toThrow("PUBLIC_URL");
    }
  });
});

describe.concurrent("the sign-in page", () => {
  test("can't be framed or cached, and shows where the user will return to", async () => {
    const { ask } = await newApp();
    const response = await openPage(ask);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toContain("this computer");

    const website = await newApp({ client_name: "Claude", redirect_uris: ["https://evil.example/back"] });
    const page = await (await openPage({ ...website.ask, redirect_uri: "https://evil.example/back" })).text();
    expect(page).toContain("<strong>evil.example</strong>");
    expect(page).toContain("Twiggy has not checked it");
  });

  test("shows an app's name and the state as text, never as HTML", async () => {
    const attack = `"><script>alert(1)</script>`;
    const { ask } = await newApp({ client_name: attack });
    const page = await (await openPage({ ...ask, state: attack })).text();
    expect(page).not.toContain("<script");
    expect(page).toContain("&lt;script&gt;");
  });

  test.each([
    ["an unknown app", { client_id: "nobody" }],
    ["an address that is not registered", { redirect_uri: "https://evil.example/back" }],
    ["no PKCE", { code_challenge: "" }],
    ["plain PKCE", { code_challenge_method: "plain" }],
    ["another response type", { response_type: "token" }],
    ["another server's resource", { resource: "https://other.example/mcp" }],
  ])("stops at %s without redirecting", async (_name, change) => {
    const { ask } = await newApp();
    const response = await fetch(url(`/oauth/authorize?${new URLSearchParams({ ...ask, ...change })}`), { redirect: "manual" });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Can't connect to Twiggy");
    const { email } = await newUser();
    const sent = await post("/oauth/authorize", { ...ask, ...change, email, password: PASSWORD, decision: "allow" });
    expect(sent.status).toBe(400);
  });

  test("a wrong password shows the page again and gives no code", async () => {
    const { email } = await newUser();
    const reply = await allow(await newApp(), email, "wrong password");
    expect(reply.status).toBe(400);
    expect(reply.returned).toBeUndefined();
    expect(reply.text).toContain("The email or password is wrong.");
    expect(reply.text).not.toContain('value="wrong password"');
  });

  test("guessing passwords is slowed down", async () => {
    const { ask } = await newApp();
    const visitor = newVisitor();
    const guess = () => post("/oauth/authorize", { ...ask, email: "a@example.com", password: "x", decision: "allow" }, visitor);
    const replies = await Promise.all(Array.from({ length: 25 }, guess));
    expect(replies.filter(({ status }) => status === 429)).toHaveLength(5);
  });

  test("cancelling tells the app, without a sign-in", async () => {
    const { ask } = await newApp();
    const { returned } = await post("/oauth/authorize", { ...ask, decision: "cancel" });
    expect(Object.fromEntries(returned!.searchParams)).toMatchObject({
      error: "access_denied", state: "a state", iss: url("/").origin,
    });
  });
});

describe.concurrent("codes", () => {
  test("a code gives tokens that expire within an hour", async () => {
    const { email } = await newUser();
    const app = await newApp();
    const reply = await exchange(app, await getCode(app, email));
    expect(reply.status).toBe(200);
    expect(reply.headers.get("cache-control")).toBe("no-store");
    expect(reply.json()).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
  });

  test.each([
    ["another verifier", { code_verifier: "x".repeat(43) }],
    ["another return address", { redirect_uri: "http://localhost:4000/other" }],
    ["another app", { client_id: "someone-else" }],
    ["a made-up code", { code: "twc_made_up" }],
  ])("is refused with %s", async (_name, change) => {
    const { email } = await newUser();
    const app = await newApp();
    const reply = await exchange(app, await getCode(app, email), change);
    expect(reply.status).toBe(400);
    expect(reply.json().error).toBe("invalid_grant");
  });

  test("is refused for another server's resource", async () => {
    const { email } = await newUser();
    const app = await newApp();
    const reply = await exchange(app, await getCode(app, email), { resource: "https://other.example/mcp" });
    expect(reply.json().error).toBe("invalid_target");
  });

  test("is refused after it expires", async () => {
    const { email, id } = await newUser();
    const app = await newApp();
    const code = await getCode(app, email);
    const [grant] = await db.select().from(oauthGrants).where(eq(oauthGrants.userId, id));
    await db.update(oauthCodes).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(oauthCodes.grantId, grant!.id));
    expect((await exchange(app, code)).json().error).toBe("invalid_grant");
  });

  test("a second use fails and ends what the first one gave", async () => {
    const { email } = await newUser();
    const app = await newApp();
    const code = await getCode(app, email);
    const { access_token } = (await exchange(app, code)).json();
    expect(await mcpStatus(access_token)).toBe(200);
    expect((await exchange(app, code)).json().error).toBe("invalid_grant");
    expect(await mcpStatus(access_token)).toBe(401);
  });

  test("ten uses at the same moment succeed at most once", async () => {
    const { email } = await newUser();
    const app = await newApp();
    const code = await getCode(app, email);
    const replies = await Promise.all(Array.from({ length: 10 }, () => exchange(app, code)));
    expect(replies.filter(({ status }) => status === 200)).toHaveLength(1);
  });
});

describe.concurrent("tokens", () => {
  test("an app's token works on /mcp but can't touch the REST API", async () => {
    const { tokens, user } = await connected();
    expect(await mcpStatus(tokens.access_token)).toBe(200);
    const change = await request("PATCH", "/api/me", { allergens: [] }, tokens.access_token);
    expect(change.status).toBe(403);
    expect(change.body.error.code).toBe("MCP_ONLY_TOKEN");
    expect((await request("GET", "/api/me", undefined, user.token)).body.allergens).toEqual(["peanut"]);
  });

  test("the normal login token still works on /mcp", async () => {
    const { token } = await newUser();
    expect(await mcpStatus(token)).toBe(200);
  });

  test("codes and refresh tokens are not access tokens", async () => {
    const { tokens } = await connected();
    expect(await mcpStatus(tokens.refresh_token)).toBe(401);
  });

  test("refreshing gives new tokens, and a retry straight after still works", async () => {
    const { app, tokens } = await connected();
    const next = (await refresh(app, tokens.refresh_token)).json();
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect(await mcpStatus(next.access_token)).toBe(200);
    expect((await refresh(app, tokens.refresh_token)).status).toBe(200);
  });

  test("a replaced refresh token that turns up later ends the connection", async () => {
    const { app, tokens } = await connected();
    const next = (await refresh(app, tokens.refresh_token)).json();
    const longAgo = new Date(Date.now() - 60_000);
    const hash = createHash("sha256").update(tokens.refresh_token).digest();
    await db.update(oauthRefreshTokens).set({ usedAt: longAgo }).where(eq(oauthRefreshTokens.tokenHash, hash));
    expect((await refresh(app, tokens.refresh_token)).json().error).toBe("invalid_grant");
    expect((await refresh(app, next.refresh_token)).json().error).toBe("invalid_grant");
    expect(await mcpStatus(next.access_token)).toBe(401);
  });

  test("a refresh token works only for its own app, and not after it expires", async () => {
    const { app, tokens } = await connected();
    expect((await refresh(await newApp(), tokens.refresh_token)).json().error).toBe("invalid_grant");
    const hash = createHash("sha256").update(tokens.refresh_token).digest();
    await db.update(oauthRefreshTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(oauthRefreshTokens.tokenHash, hash));
    expect((await refresh(app, tokens.refresh_token)).json().error).toBe("invalid_grant");
  });

  test.each(["access_token", "refresh_token"] as const)("revoking the %s ends the connection only", async (kind) => {
    const { app, tokens, user } = await connected();
    expect((await post("/oauth/revoke", { token: tokens[kind] })).status).toBe(200);
    expect(await mcpStatus(tokens.access_token)).toBe(401);
    expect((await refresh(app, tokens.refresh_token)).json().error).toBe("invalid_grant");
    expect(await mcpStatus(user.token)).toBe(200);
    expect((await post("/oauth/revoke", { token: "unknown" })).status).toBe(200);
  });

  test("an unknown grant type is refused by name", async () => {
    const { client_id } = await newApp();
    expect((await post("/oauth/token", { client_id, grant_type: "password" })).json().error).toBe("unsupported_grant_type");
  });
});

describe("creating an account while connecting", () => {
  const answers = {
    email: "new@example.com", password: PASSWORD, diet: "veg", allergens: "peanut", city: "Pune",
    address: "12 Test Road", budget: "350.50",
  };
  const create = (app: App, changes: Record<string, string> = {}, leaveOut: string[] = []) => {
    const fields: Record<string, string> = { ...app.ask, ...answers, ...changes, decision: "create" };
    for (const name of leaveOut) delete fields[name];
    return post("/oauth/authorize", fields);
  };
  const usersCalled = (email: string) => db.select().from(users).where(eq(users.email, email));

  test("the page offers it, and keeps the app's request and the email", async () => {
    const app = await newApp();
    expect(await (await openPage(app.ask)).text()).toContain('value="show_signup"');
    const { status, text } = await post("/oauth/authorize", { ...app.ask, email: "a@example.com", password: "secret typed", decision: "show_signup" });
    expect(status).toBe(200);
    expect(text).toContain("Create a Twiggy account and connect Test app");
    expect(text).toContain(`name="code_challenge" value="${app.ask.code_challenge}"`);
    expect(text).toContain('value="a@example.com"');
    expect(text).not.toContain("secret typed");
    expect(text).not.toContain("role=\"alert\"");
    expect((await post("/oauth/authorize", { ...app.ask, decision: "show_signin" })).text).toContain("Sign in and allow");
  });

  test("makes the account, connects the app, and the same login works everywhere", async () => {
    const app = await newApp();
    const { status, returned } = await create(app);
    expect(status).toBe(303);
    expect(returned!.searchParams.get("state")).toBe("a state");
    const tokens = (await exchange(app, returned!.searchParams.get("code")!)).json();
    expect(await mcpStatus(tokens.access_token)).toBe(200);

    const login = await request("POST", "/api/auth/login", { email: answers.email, password: PASSWORD });
    expect(login.body.user).toMatchObject({
      diet: "veg", allergens: ["peanut"], city: "Pune", address: "12 Test Road", budget: 350.5,
    });
  });

  test("keeps every ticked allergy", async () => {
    const app = await newApp();
    const body = new URLSearchParams({ ...app.ask, ...answers, email: "many@example.com", decision: "create" });
    body.append("allergens", "tree_nut");
    const reply = await fetch(url("/oauth/authorize"), { method: "POST", headers: newVisitor(), body, redirect: "manual" });
    expect(reply.status).toBe(303);
    expect((await usersCalled("many@example.com"))[0]!.allergens).toEqual(["peanut", "tree_nut"]);
  });

  test("no allergies has to be said", async () => {
    const app = await newApp();
    const silent = await create(app, { email: "none@example.com" }, ["allergens"]);
    expect(silent.status).toBe(400);
    expect(silent.text).toContain("Choose your allergies");
    const both = await create(app, { email: "none@example.com", no_allergies: "yes" });
    expect(both.text).toContain("Keep only the right one");
    expect(await usersCalled("none@example.com")).toEqual([]);
    expect((await create(app, { email: "none@example.com", no_allergies: "yes" }, ["allergens"])).status).toBe(303);
    expect((await usersCalled("none@example.com"))[0]!.allergens).toEqual([]);
  });

  test.each([
    ["email", "nonsense", "valid email"], ["password", "short", "8 to 200"], ["diet", "", "your diet"],
    ["allergens", "mustard", "from the list"], ["city", "Paris", "your city"], ["address", " ", "delivery address"],
    ["budget", "-5", "amount in rupees"], ["budget", "lots", "amount in rupees"],
  ])("a wrong %s (%s) is explained and nothing is created", async (field, value, message) => {
    const reply = await create(await newApp(), { email: "wrong@example.com", [field]: value });
    expect(reply.status).toBe(400);
    expect(reply.text).toContain(message);
    expect(reply.text).not.toContain(PASSWORD);
    expect(await usersCalled("wrong@example.com")).toEqual([]);
  });

  test("an email that is taken leads to the sign-in form and changes nothing", async () => {
    const { email } = await newUser();
    const reply = await create(await newApp(), { email, password: "another password" });
    expect(reply.status).toBe(409);
    expect(reply.returned).toBeUndefined();
    expect(reply.text).toContain("already exists");
    expect(reply.text).toContain("Sign in and allow");
    expect((await usersCalled(email))[0]!.allergens).toEqual(["peanut"]);
  });

  test("typed text can't add anything to the page", async () => {
    const { text } = await create(await newApp(), { address: '"><script>x</script>', city: "" });
    expect(text).not.toContain("<script>");
  });
});

describe("apps", () => {
  test("may register https, localhost and Cursor addresses only", async () => {
    const good = ["https://a.example/cb", "http://127.0.0.1:1/cb", "cursor://anysphere.cursor-mcp/oauth/callback"];
    expect((await register({ redirect_uris: good })).status).toBe(201);
    const before = (await db.select().from(oauthClients)).length;
    for (const bad of ["http://a.example/cb", "javascript:alert(1)", "data:text/html,x", "https://a.example/#x", "https://u:p@a.example/", "nonsense"]) {
      const reply = await register({ redirect_uris: [bad] });
      expect(reply.status, bad).toBe(400);
      expect(reply.body.error).toBe("invalid_redirect_uri");
    }
    expect((await db.select().from(oauthClients)).length).toBe(before);
  });

  test("on this computer may change the port and nothing else", () => {
    const client = { id: "x", name: "x", redirectUris: ["http://localhost/callback", "https://a.example/cb"] };
    expect(allowsRedirect(client, "http://localhost:51234/callback")).toBe(true);
    expect(allowsRedirect(client, "https://a.example/cb")).toBe(true);
    for (const bad of ["http://localhost:1/other", "http://127.0.0.1:1/callback", "https://a.example:8443/cb", "https://a.example/cb?x=1"]) {
      expect(allowsRedirect(client, bad), bad).toBe(false);
    }
  });

  const id = "https://app.example/client.json";
  const text = (change: object = {}) =>
    JSON.stringify({ client_id: id, client_name: "App", redirect_uris: ["https://app.example/cb"], ...change });

  test("described by a web page must match its address", () => {
    expect(readDescription(id, text())).toMatchObject({ id, name: "App", website: "app.example" });
    expect(() => readDescription(id, text({ client_id: "https://other.example/client.json" }))).toThrow("another address");
    expect(() => readDescription(id, text({ redirect_uris: ["javascript:alert(1)"] }))).toThrow("return address");
    expect(() => readDescription(id, "<html>")).toThrow("not JSON");
  });

  test("can't make the server fetch private addresses", async () => {
    for (const bad of ["https://127.0.0.1/x", "https://[::1]/x", "https://a.example:8080/x", "https://a.example/", "https://a.example/a/../b", "https://u@a.example/x"]) {
      expect(() => checkedAddress(bad), bad).toThrow("can't be used");
    }
    for (const bad of ["10.1.2.3", "127.0.0.1", "169.254.169.254", "192.168.1.1", "100.64.0.1", "::1", "::ffff:10.0.0.1", "fe80::1", "fd00::1", "2002:a00:1::", "64:ff9b::a00:1"]) {
      expect(isPublicAddress(bad), bad).toBe(false);
    }
    for (const good of ["8.8.8.8", "172.32.0.1", "2606:4700::1111"]) expect(isPublicAddress(good), good).toBe(true);
    await expect(findClient(db, "https://localhost/client.json")).rejects.toThrow("could not be downloaded");
  });
});
