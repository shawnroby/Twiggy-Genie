import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "pg";
import { afterAll, beforeAll, inject } from "vitest";
import { createApp } from "../src/app.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { connect } from "../src/db/client.ts";
import type { ChatModel } from "../src/genie/model.ts";
import { Simulator } from "../src/orders/simulator.ts";

type Reply = { status: number; body: any; headers: Headers };

/** Starts the real app on a free port, with its own copy of the database. */
export function startApi(overrides: Partial<Config> = {}, model?: ChatModel) {
  const databaseServer = inject("databaseServer");
  const name = `test_${randomUUID().replaceAll("-", "")}`;
  const databaseUrl = `${databaseServer}/${name}`;
  const { db, close } = connect(databaseUrl);
  const simulator = new Simulator(db);
  const server = createServer();
  let base = "";

  beforeAll(async () => {
    const admin = new Client({ connectionString: `${databaseServer}/postgres` });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name} TEMPLATE twiggy`);
    await admin.end();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const config = { ...loadConfig({ DATABASE_URL: databaseUrl }), publicUrl: base, ...overrides };
    server.on("request", createApp(db, config, simulator, model));
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await simulator.stop();
    await close();
  });

  async function request(method: string, path: string, body?: unknown, token?: string): Promise<Reply> {
    const response = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined, headers: response.headers };
  }

  return { db, request, url: (path: string) => new URL(path, base) };
}
