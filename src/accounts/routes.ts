import { Router, type Request, type RequestHandler } from "express";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { parseInput } from "../errors.ts";
import { limitPerMinute } from "../rate-limit.ts";
import { createTestUser, logIn, logInInput, signUp, signUpInput } from "./accounts.ts";
import { profileChangesInput, showProfile, testProfileInput, updateProfile, type User } from "./profile.ts";
import { authenticate, revokeToken } from "./tokens.ts";

declare global {
  namespace Express {
    interface Locals {
      /** Set by `requireUser`. */
      user: User;
      /** The token this request came with. */
      token: string;
    }
  }
}

export function bearerToken(req: Request): string | undefined {
  return /^Bearer +(\S+)$/i.exec(req.get("authorization") ?? "")?.[1];
}

/** Holds the login of Twiggy's own web page. Scripts on the page can't read it. */
export const SESSION_COOKIE = "twiggy_session";

/** Browsers set this header themselves, so another website can't use the visitor's cookie. */
export function isOwnPage(req: Request): boolean {
  return req.get("sec-fetch-site") === "same-origin";
}

export function sessionToken(req: Request): string | undefined {
  if (!isOwnPage(req)) return undefined;
  return new RegExp(`(?:^|; *)${SESSION_COOKIE}=([\\w-]+)`).exec(req.get("cookie") ?? "")?.[1];
}

/**
 * Routes placed after this one can read `res.locals.user`.
 * Connected apps such as Claude get tokens for /mcp only, so they can't change a user's allergies in the profile.
 */
export function requireUser(db: Db, { allowApps = false, allowCookie = false } = {}): RequestHandler {
  return async (req, res, next) => {
    const token = bearerToken(req) ?? (allowCookie ? sessionToken(req) : undefined);
    res.locals.user = await authenticate(db, token, { allowApps });
    res.locals.token = token!;
    next();
  };
}

/** Everything here works without a token. */
export function publicAccountRoutes(db: Db, config: Config): Router {
  const router = Router();
  const loginLimit = limitPerMinute(20);

  router.post("/auth/signup", loginLimit, async (req, res) => {
    const { user, token, expiresAt } = await signUp(db, parseInput(signUpInput, req.body));
    res.status(201).json({ token, expires_at: expiresAt, user: await showProfile(db, user) });
  });

  router.post("/auth/login", loginLimit, async (req, res) => {
    const { user, token, expiresAt } = await logIn(db, parseInput(logInInput, req.body));
    res.json({ token, expires_at: expiresAt, user: await showProfile(db, user) });
  });

  if (config.evalTokensEnabled) {
    router.post("/eval/token", limitPerMinute(120), async (req, res) => {
      res.json({ token: await createTestUser(db, parseInput(testProfileInput, req.body)) });
    });
  }

  return router;
}

/** Everything here needs `requireUser` first. */
export function accountRoutes(db: Db): Router {
  const router = Router();

  router.post("/auth/logout", async (_req, res) => {
    await revokeToken(db, res.locals.token);
    res.status(204).end();
  });

  router.get("/me", async (_req, res) => {
    res.json(await showProfile(db, res.locals.user));
  });

  router.patch("/me", async (req, res) => {
    const changes = parseInput(profileChangesInput, req.body);
    res.json(await showProfile(db, await updateProfile(db, res.locals.user.id, changes)));
  });

  return router;
}
