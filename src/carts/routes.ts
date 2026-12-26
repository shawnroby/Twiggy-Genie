import { Router } from "express";
import type { Db } from "../db/client.ts";
import { parseInput } from "../errors.ts";
import { addItem, addItemInput, setQuantity, setQuantityInput, viewCart } from "./carts.ts";

/** Everything here needs `requireUser` first. Every route answers with the whole cart. */
export function cartRoutes(db: Db): Router {
  const router = Router();

  router.get("/cart", async (_req, res) => {
    res.json(await viewCart(db, res.locals.user));
  });

  router.post("/cart/items", async (req, res) => {
    res.json(await addItem(db, res.locals.user, parseInput(addItemInput, req.body)));
  });

  router.patch("/cart/items/:dishId", async (req, res) => {
    const input = parseInput(setQuantityInput, { ...req.body, dish_id: req.params.dishId });
    res.json(await setQuantity(db, res.locals.user, input));
  });

  router.delete("/cart/items/:dishId", async (req, res) => {
    const input = parseInput(setQuantityInput, { dish_id: req.params.dishId, quantity: 0 });
    res.json(await setQuantity(db, res.locals.user, input));
  });

  return router;
}
