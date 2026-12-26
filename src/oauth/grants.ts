// What a user's approval turns into: a one-time code, then an access token and a refresh token.
import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { hashToken, issueToken, newSecret } from "../accounts/tokens.ts";
import type { Db, Queryable } from "../db/client.ts";
import { apiTokens, oauthCodes, oauthGrants, oauthRefreshTokens } from "../db/schema.ts";
import { OAuthError } from "./errors.ts";

const MINUTE = 60_000;
const CODE_LIFETIME = 5 * MINUTE;
export const ACCESS_TOKEN_LIFETIME = 60 * MINUTE;
const REFRESH_TOKEN_LIFETIME = 30 * 24 * 60 * MINUTE;
/** An app whose connection dropped may send the same refresh token again within this time. */
const REFRESH_RETRY_TIME = 30_000;

type Grant = typeof oauthGrants.$inferSelect;
const fromNow = (lifetime: number) => new Date(Date.now() + lifetime);

/** Records the user's approval. */
export async function createCode(
  db: Db,
  approval: { userId: string; clientId: string; redirectUri: string; codeChallenge: string },
): Promise<string> {
  const { userId, clientId, redirectUri, codeChallenge } = approval;
  const code = newSecret("twc");
  await db.transaction(async (tx) => {
    const [grant] = await tx.insert(oauthGrants).values({ userId, clientId }).returning({ id: oauthGrants.id });
    await tx.insert(oauthCodes).values({
      codeHash: hashToken(code), grantId: grant!.id, redirectUri, codeChallenge, expiresAt: fromNow(CODE_LIFETIME),
    });
  });
  return code;
}

async function issueTokens(tx: Queryable, grant: Grant) {
  const refreshToken = newSecret("twr");
  await tx.insert(oauthRefreshTokens).values({
    tokenHash: hashToken(refreshToken), grantId: grant.id, expiresAt: fromNow(REFRESH_TOKEN_LIFETIME),
  });
  const { token } = await issueToken(tx, grant.userId, ACCESS_TOKEN_LIFETIME, grant.id);
  return {
    access_token: token,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_LIFETIME / 1000,
    refresh_token: refreshToken,
  };
}

const revokeGrant = (db: Queryable, id: string) =>
  db.update(oauthGrants).set({ revokedAt: sql`now()` }).where(eq(oauthGrants.id, id));

const refused = () => new OAuthError("invalid_grant", "This sign-in is not valid or has expired. Connect again.");

export async function exchangeCode(
  db: Db,
  input: { code: string; clientId: string; redirectUri: string; codeVerifier: string },
) {
  const tokens = await db.transaction(async (tx) => {
    // The lock makes a second use wait, so one code can't produce two sets of tokens.
    const [row] = await tx
      .select({ code: oauthCodes, grant: oauthGrants })
      .from(oauthCodes)
      .innerJoin(oauthGrants, eq(oauthGrants.id, oauthCodes.grantId))
      .where(eq(oauthCodes.codeHash, hashToken(input.code)))
      .for("update");
    if (!row || row.grant.clientId !== input.clientId || row.grant.revokedAt) return undefined;
    if (row.code.usedAt) {
      // Someone else may have copied the code. End everything that came from it. Returning keeps this change.
      await revokeGrant(tx, row.grant.id);
      return undefined;
    }
    const challenge = createHash("sha256").update(input.codeVerifier).digest("base64url");
    const matches = row.code.redirectUri === input.redirectUri && row.code.codeChallenge === challenge;
    if (!matches || row.code.expiresAt.getTime() <= Date.now()) return undefined;
    await tx.update(oauthCodes).set({ usedAt: new Date() }).where(eq(oauthCodes.codeHash, row.code.codeHash));
    return issueTokens(tx, row.grant);
  });
  if (!tokens) throw refused();
  return tokens;
}

/** Each refresh replaces the refresh token. A replaced one that turns up later may be stolen, and ends the connection. */
export async function refreshTokens(db: Db, input: { refreshToken: string; clientId: string }) {
  const tokens = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ token: oauthRefreshTokens, grant: oauthGrants })
      .from(oauthRefreshTokens)
      .innerJoin(oauthGrants, eq(oauthGrants.id, oauthRefreshTokens.grantId))
      .where(eq(oauthRefreshTokens.tokenHash, hashToken(input.refreshToken)))
      .for("update");
    if (!row || row.grant.clientId !== input.clientId || row.grant.revokedAt) return undefined;
    if (row.token.expiresAt.getTime() <= Date.now()) return undefined;
    if (!row.token.usedAt) {
      await tx
        .update(oauthRefreshTokens)
        .set({ usedAt: new Date() })
        .where(eq(oauthRefreshTokens.tokenHash, row.token.tokenHash));
    } else if (row.token.usedAt.getTime() < Date.now() - REFRESH_RETRY_TIME) {
      await revokeGrant(tx, row.grant.id);
      return undefined;
    }
    return issueTokens(tx, row.grant);
  });
  if (!tokens) throw refused();
  return tokens;
}

/** Ends the connection that an access or refresh token belongs to. An unknown token is not an error (RFC 7009). */
export async function disconnect(db: Db, token: string): Promise<void> {
  const tokenHash = hashToken(token);
  const [found] = await db
    .select({ grantId: oauthRefreshTokens.grantId })
    .from(oauthRefreshTokens)
    .where(eq(oauthRefreshTokens.tokenHash, tokenHash))
    .union(db.select({ grantId: sql<string>`${apiTokens.grantId}` }).from(apiTokens).where(eq(apiTokens.tokenHash, tokenHash)));
  if (found?.grantId) await revokeGrant(db, found.grantId);
}
