import { isDeepStrictEqual } from "node:util";
import type { Client } from "pg";
import { cities, readDataset } from "./dataset.ts";
import { fail, withClient } from "./db.ts";

/** Compares the rows in one table with the rows from the dataset, value by value. */
async function compare(client: Client, label: string, sql: string, expected: { id: string }[]): Promise<boolean> {
  const { rows } = await client.query<{ row: { id: string } }>(sql);
  const stored = new Map(rows.map(({ row }) => [row.id, row]));
  const wrong = expected.filter((row) => !isDeepStrictEqual(stored.get(row.id), row));
  const ok = wrong.length === 0 && stored.size === expected.length;
  const detail = wrong.length > 0 ? `, ${wrong.length} differ, first: ${wrong[0]!.id}` : "";
  console.log(`${ok ? "OK  " : "FAIL"} ${label}: ${stored.size} stored, ${expected.length} expected${detail}`);
  return ok;
}

async function main(): Promise<void> {
  const { restaurants, dishes } = await readDataset();

  const results = await withClient(async (client) => [
    await compare(
      client,
      "cities",
      "SELECT jsonb_build_object('id', name, 'lat', lat, 'lng', lng) AS row FROM cities",
      cities.map(({ name, lat, lng }) => ({ id: name, lat, lng })),
    ),
    await compare(
      client,
      "restaurants",
      `SELECT to_jsonb(r) || jsonb_build_object(
         'opens_at', to_char(opens_at, 'HH24:MI'), 'closes_at', to_char(closes_at, 'HH24:MI')) AS row
       FROM restaurants r`,
      restaurants,
    ),
    await compare(client, "dishes", "SELECT to_jsonb(d) - 'is_available' AS row FROM dishes d", dishes),
  ]);

  if (results.includes(false)) throw new Error("The database does not match the dataset. Run: npm run db:seed");
  console.log("\nThe database is ready.");
}

await main().catch(fail);
