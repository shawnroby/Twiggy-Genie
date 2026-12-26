import type { ErrorRequestHandler } from "express";
import { z } from "zod";

/** An expected failure. `code` is stable, so an assistant or a test can rely on it. */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Checks input from outside. Every problem is reported at once, with the field it belongs to. */
export function parseInput<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const fields = result.error.issues.map((issue) => ({ field: issue.path.join("."), message: issue.message }));
  const summary = fields.map(({ field, message }) => (field ? `${field}: ${message}` : message)).join("; ");
  throw new AppError(400, "INVALID_INPUT", summary, { fields });
}

/** Turns any error into one that is safe to show. Unexpected ones are logged and hidden. */
export function toVisibleError(error: unknown): AppError {
  const known = toAppError(error);
  if (known) return known;
  logError(error);
  return new AppError(500, "INTERNAL_ERROR", "Something went wrong on our side. Please try again.");
}

/** The same shape for the REST API and for MCP tools. */
export const errorBody = ({ code, message, details }: AppError) => ({ error: { code, message, details } });

function toAppError(error: unknown): AppError | undefined {
  if (error instanceof AppError) return error;
  // Express's JSON reader marks its own errors with a type.
  const type = error instanceof Error && "type" in error ? error.type : undefined;
  if (type === "entity.parse.failed") return new AppError(400, "INVALID_JSON", "The request body is not valid JSON.");
  if (type === "entity.too.large") return new AppError(413, "BODY_TOO_LARGE", "The request body is too large.");
  return undefined;
}

/** Drizzle puts query values, such as password hashes, in its error message. Log only the database's own error. */
function safeToLog(error: unknown): unknown {
  if (!(error instanceof Error) || !("query" in error)) return error;
  const cause = error.cause;
  if (!(cause instanceof Error)) return "A database query failed.";
  return `Database error ${"code" in cause ? cause.code : ""}: ${cause.message}`;
}

export function logError(error: unknown): void {
  console.error(safeToLog(error));
}

/** The one place where errors become responses. */
export const errorHandler: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  const visible = toVisibleError(error);
  if (visible.status === 401 && !res.get("WWW-Authenticate")) res.set("WWW-Authenticate", "Bearer");
  res.status(visible.status).json(errorBody(visible));
};
