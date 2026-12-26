import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

export function connect(databaseUrl: string) {
  const pool = new Pool({ connectionString: databaseUrl, max: 10, connectionTimeoutMillis: 15_000 });
  // Neon closes idle connections when it sleeps. Without a listener, that would stop the process.
  pool.on("error", (error) => console.warn(`An idle database connection closed: ${error.message}`));
  return { db: drizzle(pool), close: () => pool.end() };
}

export type Db = ReturnType<typeof connect>["db"];
/** A database or an open transaction. */
export type Queryable = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];
