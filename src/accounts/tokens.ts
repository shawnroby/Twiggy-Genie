import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { apiTokens, oauthGrants, users } from "../db/schema.ts";
import { AppError } from "../errors.ts";
import type { User } from "./profile.ts";

const HOUR = 60 * 60 * 1000;
export const LOGIN_TOKEN_LIFETIME = 30 * 24 * HOUR;
export const TEST_TOKEN_LIFETIME = 24 * HOUR;

// A token is 256 random bits, so a fast hash is enough. Passwords need a slow one.
export const hashToken = (token: string) => createHash("sha256").update(token).digest();
export const newSecret = (prefix: string) => `${prefix}_${randomBytes(32).toString("base64url")}`;

/** `grantId` ties the token to a connected app. */
export async function issueToken(db: Queryable, userId: string, lifetime: number, grantId?: string) {
  const token = newSecret("twg");
  const expiresAt = new Date(Date.now() + lifetime);
  await db.insert(apiTokens).values({ tokenHash: hashToken(token), userId, expiresAt, grantId });
  return { token, expiresAt };
}

/** Finds the user a token belongs to. The REST routes and the MCP endpoint both use this. */
export async function authenticate(
  db: Queryable,
  token: string | undefined,
  { allowApps }: { allowApps: boolean },
): Promise<User> {
  if (!token) throw new AppError(401, "UNAUTHENTICATED", "Send your token as: Authorization: Bearer <token>");
  const [row] = await db
    .select({ user: users, grantId: apiTokens.grantId })
    .from(apiTokens)
    .innerJoin(users, eq(users.id, apiTokens.userId))
    .leftJoin(oauthGrants, eq(oauthGrants.id, apiTokens.grantId))
    .where(
      and(
        eq(apiTokens.tokenHash, hashToken(token)),
        isNull(apiTokens.revokedAt),
        isNull(oauthGrants.revokedAt),
        gt(apiTokens.expiresAt, sql`now()`),
      ),
    );
  if (!row) throw new AppError(401, "UNAUTHENTICATED", "This token is not valid or has expired. Log in again.");
  if (row.grantId && !allowApps) {
    throw new AppError(403, "MCP_ONLY_TOKEN", "This token was given to a connected app and works only on /mcp.");
  }
  return row.user;
}

export async function revokeToken(db: Queryable, token: string): Promise<void> {
  await db.update(apiTokens).set({ revokedAt: sql`now()` }).where(eq(apiTokens.tokenHash, hashToken(token)));
}
