import { Router } from "express";
import { z } from "zod";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { parseInput } from "../errors.ts";
import { cancelUserOrder, listOrders, placeInput, placeOrder, previewInput, previewOrder, trackOrder } from "./orders.ts";
import type { Simulator } from "./simulator.ts";

const orderId = z.object({ id: z.uuid() });

/** Everything here needs `requireUser` first. */
export function orderRoutes(db: Db, config: Config, simulator: Simulator): Router {
  const router = Router();

  router.post("/orders/preview", async (req, res) => {
    // With no limits to state, the body can be left out.
    res.json(await previewOrder(db, res.locals.user, parseInput(previewInput, req.body ?? {})));
  });

  router.post("/orders", async (req, res) => {
    const input = parseInput(placeInput, req.body);
    const { created, order } = await placeOrder(db, res.locals.user, input, config.simulatorSpeed);
    if (created) simulator.wake();
    res.status(created ? 201 : 200).json(order);
  });

  router.get("/orders", async (_req, res) => {
    res.json({ orders: await listOrders(db, res.locals.user) });
  });

  router.get("/orders/:id", async (req, res) => {
    res.json(await trackOrder(db, res.locals.user, parseInput(orderId, req.params).id));
  });

  router.post("/orders/:id/cancel", async (req, res) => {
    res.json(await cancelUserOrder(db, res.locals.user, parseInput(orderId, req.params).id));
  });

  return router;
}
