import type { RequestHandler, Response } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { AppError } from "./errors.ts";

/** Counts requests for each client address, or for each `key`. */
export function limitPerMinute(limit: number, key?: (res: Response) => string): RequestHandler {
  return rateLimit({
    windowMs: 60_000,
    limit,
    keyGenerator: (req, res) => (key ? key(res as Response) : ipKeyGenerator(req.ip ?? "")),
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, _res, next) =>
      next(new AppError(429, "TOO_MANY_REQUESTS", "Too many requests. Wait a minute and try again.")),
  });
}
