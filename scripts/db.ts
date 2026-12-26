import { Client } from "pg";

/** Connects, runs `work`, and always closes the connection. */
export async function withClient<T>(work: (client: Client) => Promise<T>): Promise<T> {
  // Neon recommends its direct connection for this. The pooled one also works, because each script
  // does its work in one transaction or only reads.
  const connectionString = process.env.DIRECT_URL || process.env.DATABASE_URL;
  if (!connectionString || connectionString.includes("USER:PASSWORD@HOST")) {
    throw new Error("DIRECT_URL or DATABASE_URL is not set. Copy .env.example to .env and paste your Neon connection strings.");
  }
  const client = new Client({ connectionString });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Runs `work` in a transaction. Any error rolls everything back. */
export async function inTransaction<T>(client: Client, work: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/** Prints a failure without a stack trace, and makes the command exit with an error. */
export function fail(error: unknown): void {
  const messages = error instanceof AggregateError ? error.errors.map(String) : [String(error)];
  console.error(`\nFailed. ${messages.join("\n")}`);
  process.exitCode = 1;
}
