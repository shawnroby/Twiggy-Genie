import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { Router, type RequestHandler } from "express";
import type { User } from "../accounts/profile.ts";
import { bearerToken } from "../accounts/routes.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { AppError, logError } from "../errors.ts";
import type { Simulator } from "../orders/simulator.ts";
import { createTwiggyServer } from "./tools.ts";

/** The MCP specification asks for this check. Only browsers send an Origin header. */
function checkOrigin(allowed: string[]): RequestHandler {
  return (req, _res, next) => {
    const origin = req.get("origin");
    const isLocal = origin !== undefined && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);
    if (origin === undefined || isLocal || allowed.includes(origin)) return next();
    throw new AppError(403, "ORIGIN_NOT_ALLOWED", `Websites at ${origin} may not use this server.`);
  };
}

/** Streamable HTTP at /mcp. Needs `requireUser` first. Nothing is kept between requests. */
export function mcpRoutes(db: Db, config: Config, simulator: Simulator): Router {
  const handler = createMcpHandler(
    // `requireUser` has already checked the token, and the route below passes its user on.
    ({ authInfo }) => createTwiggyServer(db, config, simulator, authInfo!.extra!.user as User),
    { onerror: logError },
  );
  const handle = toNodeHandler(handler, { onerror: logError });

  const router = Router();
  router.all("/", checkOrigin(config.mcpAllowedOrigins), async (req, res) => {
    const { user } = res.locals;
    const auth = { token: bearerToken(req)!, clientId: user.id, scopes: [], extra: { user } };
    await handle(Object.assign(req, { auth }), res, req.body);
  });
  return router;
}
