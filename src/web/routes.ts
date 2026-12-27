// Signs people in on Twiggy's own web page, and serves the page. The token stays in a cookie that scripts can't read.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import express, { Router, type RequestHandler, type Response } from "express";
import { logIn, logInInput, signUp } from "../accounts/accounts.ts";
import { showProfile, type User } from "../accounts/profile.ts";
import { isOwnPage, SESSION_COOKIE, sessionToken } from "../accounts/routes.ts";
import { authenticate, revokeToken } from "../accounts/tokens.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { AppError, parseInput } from "../errors.ts";
import { checkSignUp } from "../oauth/signup.ts";
import { limitPerMinute } from "../rate-limit.ts";

/** Without this, another website could sign a visitor in to an account that is not theirs. */
const ownPageOnly: RequestHandler = (req, _res, next) => {
  if (!isOwnPage(req)) throw new AppError(403, "OWN_PAGE_ONLY", "Only Twiggy's own web page can do this.");
  next();
};

export function sessionRoutes(db: Db, config: Config): Router {
  const router = Router();
  const limit = limitPerMinute(20);
  const cookie = { httpOnly: true, sameSite: "strict", secure: config.publicUrl.startsWith("https:"), path: "/api" } as const;

  async function open(res: Response, { user, token, expiresAt }: { user: User; token: string; expiresAt: Date }) {
    res.cookie(SESSION_COOKIE, token, { ...cookie, expires: expiresAt });
    res.json({ user: await showProfile(db, user) });
  }

  router.get("/session", async (req, res) => {
    const token = sessionToken(req);
    // Not signed in is a normal answer here, not an error.
    const user = token && (await authenticate(db, token, { allowApps: false }).catch((error: unknown) => {
      if (error instanceof AppError) return undefined;
      throw error;
    }));
    res.set("Cache-Control", "no-store").json({ user: user ? await showProfile(db, user) : null });
  });

  router.post("/session/login", ownPageOnly, limit, async (req, res) => {
    await open(res, await logIn(db, parseInput(logInInput, req.body)));
  });

  router.post("/session/signup", ownPageOnly, limit, async (req, res) => {
    const checked = checkSignUp(req.body);
    if ("error" in checked) throw new AppError(400, "INVALID_INPUT", checked.error);
    await open(res, await signUp(db, checked.input));
  });

  router.post("/session/logout", ownPageOnly, async (req, res) => {
    const token = sessionToken(req);
    if (token) await revokeToken(db, token);
    res.clearCookie(SESSION_COOKIE, cookie).status(204).end();
  });

  return router;
}

const FOLDER = fileURLToPath(new URL("../../web/dist", import.meta.url));

const HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export function pageRoutes(): Router {
  const router = Router();
  if (!existsSync(FOLDER)) {
    router.get("/", (_req, res) => {
      res.status(503).type("text").send("The web page is not built yet. Run: npm run build");
    });
    return router;
  }
  router.use(express.static(FOLDER, {
    setHeaders(res, path) {
      res.set(HEADERS);
      // Built files have their content's hash in the name, so they never change.
      res.set("Cache-Control", path.includes("/assets/") ? "public, max-age=31536000, immutable" : "no-cache");
    },
  }));
  return router;
}
