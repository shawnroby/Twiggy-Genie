// Gives the tests their own Postgres, never Neon. The "twiggy" database holds the dataset, and each test file
// works on its own copy of it, so files can run at the same time.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  interface ProvidedContext {
    databaseServer: string;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function postgresPrograms(): string {
  try {
    return execFileSync("pg_config", ["--bindir"], { encoding: "utf8" }).trim();
  } catch {
    throw new Error("The tests need Postgres installed on this computer (the pg_config command was not found).");
  }
}

export default async function setup(project: TestProject) {
  const programs = postgresPrograms();
  const folder = mkdtempSync(join(tmpdir(), "twiggy-test-"));
  const data = join(folder, "data");
  const port = await freePort();
  const run = (program: string, args: string[]) => execFileSync(join(programs, program), args, { stdio: "ignore" });
  const stop = () => {
    try {
      run("pg_ctl", ["stop", "-D", data, "-m", "immediate"]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  };

  // Durability is off because this database is deleted after the run.
  run("initdb", ["-D", data, "-U", "twiggy", "--auth=trust", "--encoding=UTF8", "--no-sync"]);
  const options = `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c fsync=off`;
  run("pg_ctl", ["start", "-w", "-D", data, "-l", join(folder, "log"), "-o", options]);

  try {
    const server = `postgresql://twiggy@127.0.0.1:${port}`;
    run("createdb", [`--maintenance-db=${server}/postgres`, "twiggy"]);
    const env = { ...process.env, DIRECT_URL: `${server}/twiggy` };
    for (const script of ["migrate", "seed", "check"]) {
      execFileSync(process.execPath, [`scripts/${script}.ts`], { env, stdio: ["ignore", "ignore", "inherit"] });
    }
    project.provide("databaseServer", server);
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}
