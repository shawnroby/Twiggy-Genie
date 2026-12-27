import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db, Queryable } from "../db/client.ts";
import { ALLERGENS, cities, users } from "../db/schema.ts";
import { AppError } from "../errors.ts";
import { distanceKm } from "../geo.ts";

export type User = typeof users.$inferSelect;
export type Diet = User["diet"];
export type Allergen = User["allergens"][number];

export const DIETS = users.diet.enumValues;
export const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"] as const;

/** Farther than this from the city centre, coordinates are taken to be a mistake. */
const MAX_KM_FROM_CENTRE = 60;

// Input ---------------------------------------------------------------------

/**
 * Accepts the listed values and common other names for them, ignoring case.
 * Anything else is refused with the list. Dropping an unknown allergen silently would be unsafe.
 */
function oneOf<T extends string>(label: string, values: readonly T[], otherNames: Record<string, T>) {
  const key = (value: string) => value.trim().toLowerCase().replace(/[\s_-]+/g, " ");
  const lookup = new Map<string, T>(Object.entries(otherNames));
  for (const value of values) lookup.set(key(value), value);

  const check = z.string().transform((value, context): T => {
    const match = lookup.get(key(value));
    if (match) return match;
    context.addIssue({ code: "custom", message: `"${value}" is not a supported ${label}. Use one of: ${values.join(", ")}` });
    return z.NEVER;
  });
  // MCP clients show this to the model.
  return check.describe(`One of: ${values.join(", ")}`);
}

export const diet = oneOf("diet", DIETS, {
  vegetarian: "veg",
  "non veg": "nonveg",
  "non vegetarian": "nonveg",
  eggitarian: "eggetarian",
});

// A broader match is safe here: it can only rule out more dishes.
export const allergen = oneOf("allergen", ALLERGENS, {
  milk: "dairy",
  lactose: "dairy",
  eggs: "egg",
  wheat: "gluten",
  peanuts: "peanut",
  groundnut: "peanut",
  groundnuts: "peanut",
  prawn: "shellfish",
  prawns: "shellfish",
  shrimp: "shellfish",
  crab: "shellfish",
  soya: "soy",
  soybean: "soy",
  "tree nuts": "tree_nut",
  cashew: "tree_nut",
  cashews: "tree_nut",
  almond: "tree_nut",
  almonds: "tree_nut",
});

const city = oneOf("city", CITIES, {
  bangalore: "Bengaluru",
  bombay: "Mumbai",
  "new delhi": "Delhi",
  madras: "Chennai",
});

/** Rupees, with at most two decimals. */
export const rupees = z
  .number()
  .positive()
  .max(1_000_000)
  .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, "Use at most two decimals");

const profileFields = {
  diet,
  // Required, so that nobody is treated as allergy-free because a field was forgotten.
  allergens: z.array(allergen).max(50).transform((list) => [...new Set(list)].sort()),
  city,
  budget: rupees.nullish(),
};

const locationFields = {
  address: z.string().trim().min(1).max(300).nullish(),
  lat: z.number().min(-90).max(90).nullish(),
  lng: z.number().min(-180).max(180).nullish(),
};

/** For POST /api/eval/token. Extra fields are ignored. */
export const testProfileInput = z.object(profileFields);
/** For sign-up, beside the email and password. */
export const newProfileInput = z.strictObject({ ...profileFields, ...locationFields });
/** For PATCH /api/me. Unknown fields are refused, so a misspelt "allergens" cannot pass unnoticed. */
export const profileChangesInput = z.strictObject({ ...profileFields, ...locationFields }).partial();

type NewProfile = z.output<typeof newProfileInput>;
type ProfileChanges = z.output<typeof profileChangesInput>;

// Rules ---------------------------------------------------------------------

function toPaise(budget: number | null | undefined): number | null {
  return budget == null ? null : Math.round(budget * 100);
}

async function cityCentre(db: Queryable, name: string) {
  const [centre] = await db.select({ lat: cities.lat, lng: cities.lng }).from(cities).where(eq(cities.name, name));
  if (!centre) throw new Error(`${name} is not in the cities table. Run: npm run db:seed`);
  return centre;
}

async function checkLocation(db: Queryable, place: Pick<User, "city" | "lat" | "lng">): Promise<void> {
  if ((place.lat === null) !== (place.lng === null)) {
    throw new AppError(400, "INVALID_INPUT", "Send lat and lng together.");
  }
  if (place.lat === null || place.lng === null) return;
  const km = distanceKm({ lat: place.lat, lng: place.lng }, await cityCentre(db, place.city));
  if (km > MAX_KM_FROM_CENTRE) {
    throw new AppError(400, "LOCATION_OUTSIDE_CITY", `These coordinates are not in ${place.city}.`, { city: place.city });
  }
}

/** Turns checked input into column values for a new user. */
export async function newProfile(db: Queryable, input: NewProfile) {
  const values = {
    diet: input.diet,
    allergens: input.allergens,
    city: input.city,
    defaultBudgetPaise: toPaise(input.budget),
    address: input.address ?? null,
    lat: input.lat ?? null,
    lng: input.lng ?? null,
  };
  await checkLocation(db, values);
  return values;
}

export async function updateProfile(db: Db, userId: string, changes: ProfileChanges): Promise<User> {
  return db.transaction(async (tx) => {
    // Two changes at once take turns, so neither is lost.
    const [current] = await tx.select().from(users).where(eq(users.id, userId)).for("update");
    if (!current) throw new AppError(401, "UNAUTHENTICATED", "This account no longer exists.");

    const next = { ...current };
    if (changes.diet !== undefined) next.diet = changes.diet;
    if (changes.allergens !== undefined) next.allergens = changes.allergens;
    if (changes.budget !== undefined) next.defaultBudgetPaise = toPaise(changes.budget);

    // An address belongs to its city, and coordinates belong to their address.
    if (changes.city !== undefined && changes.city !== current.city) {
      next.city = changes.city;
      next.address = next.lat = next.lng = null;
    }
    if (changes.address !== undefined && changes.address !== current.address) {
      next.address = changes.address;
      next.lat = next.lng = null;
    }
    if (changes.lat !== undefined) next.lat = changes.lat;
    if (changes.lng !== undefined) next.lng = changes.lng;
    await checkLocation(tx, next);

    const { diet, allergens, defaultBudgetPaise, city, address, lat, lng } = next;
    const [saved] = await tx
      .update(users)
      .set({ diet, allergens, defaultBudgetPaise, city, address, lat, lng })
      .where(eq(users.id, userId))
      .returning();
    return saved!;
  });
}

/** Where orders go: the user's own coordinates, or the city centre until they give some. */
export async function deliveryPoint(db: Queryable, user: User) {
  if (user.lat !== null && user.lng !== null) {
    return { lat: user.lat, lng: user.lng, source: "profile" as const };
  }
  return { ...(await cityCentre(db, user.city)), source: "city_centre" as const };
}

/** The profile as the API shows it. Built field by field, so the password hash can never slip in. */
export async function showProfile(db: Queryable, user: User) {
  return {
    id: user.id,
    email: user.email,
    diet: user.diet,
    allergens: user.allergens,
    budget: user.defaultBudgetPaise === null ? null : user.defaultBudgetPaise / 100,
    city: user.city,
    address: user.address,
    delivery_point: await deliveryPoint(db, user),
  };
}
