import { cities, readDataset } from "./dataset.ts";
import { fail, inTransaction, withClient } from "./db.ts";

// Safe to run again: rows are matched by id and updated, never duplicated.
// Users, carts and orders are not touched.
async function main(): Promise<void> {
  const { restaurants, dishes } = await readDataset();

  await withClient((client) =>
    inTransaction(client, async () => {
      await client.query(
        `INSERT INTO cities (name, lat, lng)
         SELECT name, lat, lng
         FROM jsonb_to_recordset($1::jsonb) AS row (name text, lat float8, lng float8)
         ON CONFLICT (name) DO UPDATE SET lat = excluded.lat, lng = excluded.lng`,
        [JSON.stringify(cities)],
      );

      await client.query(
        `INSERT INTO restaurants (id, name, city, cuisine, description, lat, lng, rating,
                                  opens_at, closes_at, is_open, price_band)
         SELECT id, name, city, cuisine, description, lat, lng, rating,
                opens_at, closes_at, is_open, price_band
         FROM jsonb_to_recordset($1::jsonb) AS row (
           id text, name text, city text, cuisine text, description text, lat float8, lng float8,
           rating numeric, opens_at time, closes_at time, is_open boolean, price_band smallint)
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name, city = excluded.city, cuisine = excluded.cuisine,
           description = excluded.description, lat = excluded.lat, lng = excluded.lng,
           rating = excluded.rating, opens_at = excluded.opens_at, closes_at = excluded.closes_at,
           is_open = excluded.is_open, price_band = excluded.price_band`,
        [JSON.stringify(restaurants)],
      );

      await client.query(
        `INSERT INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level,
                             allergens, price_paise, prep_minutes, rating)
         SELECT id, restaurant_id, name, veg_type, jain_friendly, spice_level,
                allergens, price_paise, prep_minutes, rating
         FROM jsonb_to_recordset($1::jsonb) AS row (
           id text, restaurant_id text, name text, veg_type text, jain_friendly boolean,
           spice_level smallint, allergens text[], price_paise integer, prep_minutes smallint,
           rating numeric)
         ON CONFLICT (id) DO UPDATE SET
           restaurant_id = excluded.restaurant_id, name = excluded.name,
           veg_type = excluded.veg_type, jain_friendly = excluded.jain_friendly,
           spice_level = excluded.spice_level, allergens = excluded.allergens,
           price_paise = excluded.price_paise, prep_minutes = excluded.prep_minutes,
           rating = excluded.rating`,
        [JSON.stringify(dishes)],
      );
    }),
  );

  console.log(`Seeded ${cities.length} cities, ${restaurants.length} restaurants and ${dishes.length} dishes.`);
}

await main().catch(fail);
