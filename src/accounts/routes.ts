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
    }
  }
}

export function bearerToken(req: Request): string | undefined {
  return /^Bearer +(\S+)$/i.exec(req.get("authorization") ?? "")?.[1];
}

/**
 * Routes placed after this one can read `res.locals.user`.
 * Connected apps such as Claude get tokens for /mcp only, so they can't change a user's allergies in the profile.
 */
export function requireUser(db: Db, { allowApps = false } = {}): RequestHandler {
  return async (req, res, next) => {
    res.locals.user = await authenticate(db, bearerToken(req), { allowApps });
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

  router.post("/auth/logout", async (req, res) => {
    await revokeToken(db, bearerToken(req)!);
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
