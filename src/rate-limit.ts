import type { RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { AppError } from "./errors.ts";

/** Counts requests for each client address. */
export function limitPerMinute(limit: number): RequestHandler {
  return rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, _res, next) =>
      next(new AppError(429, "TOO_MANY_REQUESTS", "Too many requests. Wait a minute and try again.")),
  });
}
