import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { connect } from "./db/client.ts";
import { Simulator } from "./orders/simulator.ts";

function start(): void {
  const config = loadConfig(process.env);
  const { db, close } = connect(config.databaseUrl);
  const simulator = new Simulator(db);
  const server = createApp(db, config, simulator).listen(config.port, (error?: Error) => {
    if (error) throw error;
    console.log(`Twiggy is running at http://localhost:${config.port}`);
    // Catches up on steps that came due while the process was not running.
    simulator.wake();
  });

  // Hosts send SIGTERM before a restart. Finish open requests first.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      server.close(() => void simulator.stop().then(close));
      // MCP clients may hold a stream open for as long as they like.
      setTimeout(() => server.closeAllConnections(), 5_000).unref();
    });
  }
}

try {
  start();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
