import { Router, type Request } from "express";
import type { Db } from "../db/client.ts";
import { parseInput } from "../errors.ts";
import { menu, search, searchInput } from "./catalogue.ts";

const NUMBERS = [
  "max_price", "min_rating", "max_eta", "min_spice", "max_spice", "limit", "dishes_per_restaurant",
];

/** A web address holds only text. This gives numbers, true/false and lists their real types before they are checked. */
function readQuery(query: Request["query"]): Record<string, unknown> {
  const input: Record<string, unknown> = { ...query };
  for (const name of NUMBERS) {
    const value = input[name];
    if (typeof value === "string" && value.trim() !== "") input[name] = Number(value);
  }
  if (input.include_closed === "true") input.include_closed = true;
  if (input.include_closed === "false") input.include_closed = false;
  if (typeof input.avoid_allergens === "string") {
    input.avoid_allergens = input.avoid_allergens.split(",").filter((name) => name.trim() !== "");
  }
  return input;
}

/** Everything here needs `requireUser` first. */
export function catalogueRoutes(db: Db): Router {
  const router = Router();

  router.get("/restaurants", async (req, res) => {
    res.json(await search(db, res.locals.user, parseInput(searchInput, readQuery(req.query))));
  });

  router.get("/restaurants/:id/menu", async (req, res) => {
    res.json(await menu(db, res.locals.user, req.params.id));
  });

  return router;
}
