// What each tool returns. Clients receive these as JSON Schema, and every result is checked against them.
import { z } from "zod";
import { ALLERGENS, ORDER_STATUSES } from "../db/schema.ts";

const rupees = z.number().describe("Rupees");
const minutes = z.number().int().describe("Minutes");
const time = z.iso.datetime();

const problems = z
  .array(
    z.object({
      code: z.enum([
        "DISH_UNAVAILABLE", "DIET_CONFLICT", "ALLERGEN_CONFLICT", "ALLERGEN_UNKNOWN",
        "RESTAURANT_CLOSED", "OUTSIDE_DELIVERY_AREA", "OVER_BUDGET", "TOO_SLOW",
      ]),
      message: z.string(),
      dish_id: z.string().optional(),
    }),
  )
  .describe("Reasons this cannot be ordered. Empty when there are none");

const place = z.object({ id: z.string(), name: z.string() });

const restaurant = place.extend({
  city: z.string(),
  cuisine: z.string(),
  rating: z.number(),
  price_band: z.number().int().describe("1 is cheapest, 4 is most expensive"),
  is_open: z.boolean().describe("A closed restaurant cannot take orders"),
  hours: z.string(),
});

const dish = z.object({
  id: z.string(),
  name: z.string(),
  price: rupees,
  veg_type: z.enum(["veg", "egg", "nonveg"]),
  jain_friendly: z.boolean(),
  spice_level: z.number().int().describe("0 to 5"),
  allergens: z.array(z.enum(ALLERGENS)).nullable().describe("Null means not known. Fish and other allergens are not tracked"),
  rating: z.number(),
  prep_minutes: minutes,
  eta_minutes: minutes.nullable().describe("Delivery time for this dish. Null if the restaurant does not deliver here"),
});

const lines = z.array(
  z.object({ dish_id: z.string(), name: z.string(), quantity: z.number().int(), unit_price: rupees, line_total: rupees }),
);

export const searchOutput = z.object({
  applied: z
    .object({
      city: z.string(),
      diets: z.array(z.string()),
      avoid_allergens: z.array(z.enum(ALLERGENS)),
      max_price: rupees.nullable(),
      delivery_from_city_centre: z.boolean().describe("True if the user has no exact location, so times are estimates"),
    })
    .describe("The limits that were used, including those from the user's profile"),
  total_restaurants: z.number().int(),
  restaurants: z.array(
    restaurant.extend({
      travel_minutes: minutes,
      matching_dishes: z.number().int().describe("May be more than the dishes listed"),
      dishes: z.array(dish),
    }),
  ),
  ruled_out: z
    .array(z.object({ limit: z.string(), dishes: z.number().int(), only_this_limit: z.number().int() }))
    .optional()
    .describe("Only when nothing matched: dishes removed by each limit, and by that limit alone"),
});

export const menuOutput = z.object({
  restaurant: restaurant.extend({ delivers_to_you: z.boolean(), travel_minutes: minutes.nullable() }),
  dishes: z.array(dish.extend({ suitable: z.boolean().describe("False if this user must not be served it"), problems })),
});

export const cartOutput = z.object({
  restaurant: place.extend({ is_open: z.boolean() }).nullable().describe("Null when the cart is empty"),
  items: z.array(lines.element.extend({ suitable: z.boolean() })),
  total: rupees,
  eta_minutes: minutes.nullable(),
  problems,
});

export const previewOutput = z.object({
  confirmation_id: z.uuid().describe("place_order needs this"),
  expires_at: time,
  restaurant: place,
  items: lines,
  total: rupees,
  eta_minutes: minutes,
  delivery: z.object({
    address: z.string().nullable(),
    city: z.string(),
    to_city_centre: z.boolean().describe("True if the user has given no exact location"),
  }),
  limits: z.object({ max_total: rupees.nullable(), max_eta: z.number().nullable() }),
  needs_second_confirmation: z.boolean().describe("True above ₹2,000: ask the user to confirm the amount twice"),
  payment: z.literal("simulated"),
});

export const orderOutput = z.object({
  id: z.uuid(),
  status: z.enum(ORDER_STATUSES),
  can_cancel: z.boolean(),
  restaurant: place,
  items: lines,
  total: rupees,
  delivery_address: z.string().nullable(),
  placed_at: time,
  estimated_delivery_at: time.nullable(),
  history: z.array(z.object({ status: z.enum(ORDER_STATUSES), at: time })),
  payment: z.literal("simulated"),
});

export const placeOutput = z.object({
  already_placed: z.boolean().describe("True if this confirmation id had already placed this order. No second order was made"),
  order: orderOutput,
});
