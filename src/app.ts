import express from "express";
import { accountRoutes, publicAccountRoutes, requireUser } from "./accounts/routes.ts";
import { catalogueRoutes } from "./catalogue/routes.ts";
import { cartRoutes } from "./carts/routes.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db/client.ts";
import { AppError, errorHandler } from "./errors.ts";
import { geminiModel } from "./genie/gemini.ts";
import type { ChatModel } from "./genie/model.ts";
import { genieRoutes } from "./genie/routes.ts";
import { mcpRoutes } from "./mcp/routes.ts";
import { oauthRoutes, pointToSignIn } from "./oauth/routes.ts";
import { orderRoutes } from "./orders/routes.ts";
import type { Simulator } from "./orders/simulator.ts";
import { pageRoutes, sessionRoutes } from "./web/routes.ts";

/** Tests pass their own `model`, so they need no key and give the same result every time. */
export function createApp(db: Db, config: Config, simulator: Simulator, model?: ChatModel) {
  if (!model && config.geminiApiKey) model = geminiModel(config.geminiApiKey, config.genieModel, config.genieThinking);
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy);
  app.use(express.json({ limit: "100kb" }));

  // Does not touch the database, so a host's health checks do not keep Neon awake.
  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });

  app.use(pageRoutes());
  app.use("/api", publicAccountRoutes(db, config), sessionRoutes(db, config));
  app.use(
    "/api",
    requireUser(db, { allowCookie: true }),
    accountRoutes(db),
    catalogueRoutes(db),
    cartRoutes(db),
    orderRoutes(db, config, simulator),
    genieRoutes(db, config, model),
  );

  app.use(oauthRoutes(db, config));
  app.use("/mcp", requireUser(db, { allowApps: true }), mcpRoutes(db, config, simulator), pointToSignIn(config));

  app.use((req) => {
    throw new AppError(404, "NOT_FOUND", `There is no ${req.method} ${req.path}.`);
  });
  app.use(errorHandler);
  return app;
}
