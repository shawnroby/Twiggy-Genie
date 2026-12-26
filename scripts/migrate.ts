import { readdir, readFile } from "node:fs/promises";
import { fail, inTransaction, withClient } from "./db.ts";

const folder = new URL("../db/migrations/", import.meta.url);

async function main(): Promise<void> {
  const files = (await readdir(folder)).filter((file) => file.endsWith(".sql")).sort();

  await withClient((client) =>
    inTransaction(client, async () => {
      // Two people running this at once take turns.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('twiggy:migrate'))");
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          name       text PRIMARY KEY,
          applied_at timestamptz NOT NULL DEFAULT now()
        )`);
      const { rows } = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
      const applied = new Set(rows.map((row) => row.name));

      for (const file of files) {
        if (applied.has(file)) {
          console.log(`Already applied: ${file}`);
          continue;
        }
        await client.query(await readFile(new URL(file, folder), "utf8"));
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        console.log(`Applied: ${file}`);
      }
    }),
  );
}

await main().catch(fail);
