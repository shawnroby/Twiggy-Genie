// The apps that may ask a user for access, such as Claude or Cursor.
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { oauthClients } from "../db/schema.ts";
import { isLoopback } from "../loopback.ts";
import { OAuthError } from "./errors.ts";

export type OAuthClient = {
  id: string;
  /** Chosen by the app, so untrusted. */
  name: string;
  redirectUris: string[];
  /** The website that vouches for the app. Missing when the app only registered itself. */
  website?: string;
};

// Where a sign-in may return to -----------------------------------------------

/** Cursor returns to its desktop app through this scheme. Other apps use a website or this computer. */
const APP_SCHEMES = ["cursor:"];

function isSafeRedirect(uri: string): boolean {
  const url = URL.parse(uri);
  if (!url || url.hash || url.username || url.password) return false;
  return url.protocol === "https:" || isLoopback(url) || APP_SCHEMES.includes(url.protocol);
}

/** Must match exactly, except that apps on this computer pick a new port each time (RFC 8252). */
export function allowsRedirect(client: OAuthClient, uri: string): boolean {
  if (!isSafeRedirect(uri)) return false;
  const withoutPort = (value: string) => {
    const url = new URL(value);
    if (isLoopback(url)) url.port = "";
    return isLoopback(url) ? url.href : value;
  };
  return client.redirectUris.some((registered) => withoutPort(registered) === withoutPort(uri));
}

const redirectUris = z
  .array(z.string().max(2000).refine(isSafeRedirect, "must use https, or http on localhost"))
  .min(1)
  .max(20);
const clientName = z.string().trim().max(100);

// Apps that register themselves -----------------------------------------------

const registration = z.object({ client_name: clientName.optional(), redirect_uris: redirectUris });

export async function registerClient(db: Db, input: unknown) {
  const result = registration.safeParse(input);
  if (!result.success) {
    const [issue] = result.error.issues;
    const isRedirect = issue?.path[0] === "redirect_uris";
    throw new OAuthError(
      isRedirect ? "invalid_redirect_uri" : "invalid_client_metadata",
      `${issue?.path.join(".")}: ${issue?.message}`,
    );
  }
  const client = {
    id: randomUUID(),
    name: result.data.client_name || "An unnamed app",
    redirectUris: result.data.redirect_uris,
  };
  await db.insert(oauthClients).values(client);
  return {
    client_id: client.id,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: client.name,
    redirect_uris: client.redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

export async function findClient(db: Db, id: string): Promise<OAuthClient> {
  if (id.startsWith("https://")) return describedClient(id);
  const [client] = await db.select().from(oauthClients).where(eq(oauthClients.id, id));
  if (!client) throw new OAuthError("invalid_client", "Twiggy does not know this app. Remove the connection and add it again.");
  return client;
}

// Apps identified by the web address of a document that describes them --------
// The address comes from a stranger, so fetching it must not reach private networks.

const CACHE_TIME = 5 * 60_000;
const CACHE_SIZE = 200;
const MAX_BYTES = 64 * 1024;
const cache = new Map<string, { client: OAuthClient; until: number }>();

const badClient = (reason: string) => new OAuthError("invalid_client", `This app's description can't be used: ${reason}.`);

async function describedClient(id: string): Promise<OAuthClient> {
  const cached = cache.get(id);
  if (cached && cached.until > Date.now()) return cached.client;
  const url = checkedAddress(id);
  const client = readDescription(id, await download(url));
  cache.delete(id);
  if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value!);
  cache.set(id, { client, until: Date.now() + CACHE_TIME });
  return client;
}

export function checkedAddress(id: string): URL {
  const url = URL.parse(id);
  const isPlain = url && url.href === id && !url.username && !url.password && !url.hash && !url.port && url.pathname !== "/";
  if (!isPlain || url.protocol !== "https:") throw badClient("its address is not a plain https address");
  if (isIP(url.hostname) || url.hostname.startsWith("[")) throw badClient("its address has no domain name");
  return url;
}

const description = z.object({ client_id: z.string(), client_name: clientName.min(1), redirect_uris: redirectUris });

export function readDescription(id: string, text: string): OAuthClient {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw badClient("it is not JSON");
  }
  const result = description.safeParse(json);
  if (!result.success) throw badClient("it lacks a valid name or return address");
  if (result.data.client_id !== id) throw badClient("it belongs to another address");
  return {
    id,
    name: result.data.client_name,
    redirectUris: result.data.redirect_uris,
    website: new URL(id).hostname,
  };
}

const privateV4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) privateV4.addSubnet(network, prefix, "ipv4");
const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
// Ranges that carry an IPv4 address inside, or are only for documentation.
const specialV6 = new BlockList();
specialV6.addSubnet("2001::", 23, "ipv6");
specialV6.addSubnet("2001:db8::", 32, "ipv6");
specialV6.addSubnet("2002::", 16, "ipv6");

export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) return !privateV4.check(address, "ipv4");
  return publicV6.check(address, "ipv6") && !specialV6.check(address, "ipv6");
}

/** Checks the very address that gets connected to, so a name can't change its answer after the check. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 0);
    const [first] = addresses;
    if (!first || !addresses.every(({ address }) => isPublicAddress(address))) {
      return callback(new Error("The name leads to a private address."), "", 0);
    }
    if (options.all) return callback(null, addresses);
    callback(null, first.address, first.family);
  });
};

/** Follows no redirects, and gives up after 5 seconds. */
async function download(url: URL): Promise<string> {
  try {
    return await new Promise<string>((resolve, reject) => {
      const options = {
        lookup: publicLookup,
        signal: AbortSignal.timeout(5_000),
        headers: { accept: "application/json" },
        agent: false as const,
      };
      request(url, options, (response) => {
        if (response.statusCode !== 200) {
          response.destroy();
          return reject(new Error(`Status ${response.statusCode}`));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BYTES) return response.destroy(new Error("Too large"));
          chunks.push(chunk);
        });
        response.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        response.on("error", reject);
      })
        .on("error", reject)
        .end();
    });
  } catch {
    throw badClient("it could not be downloaded");
  }
}
