// Chat with Genie in the terminal. The server must be running: npm run dev
// Makes a new test user each time: npm run genie -- --diet veg --allergens peanut,dairy --city Pune --budget 400
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import type { GenieEvent } from "../src/genie/events.ts";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: `http://localhost:${process.env.PORT ?? 3000}` },
    diet: { type: "string", default: "veg" },
    allergens: { type: "string", default: "peanut" },
    city: { type: "string", default: "Bengaluru" },
    budget: { type: "string" },
  },
});

async function send(path: string, body: unknown, token?: string): Promise<Response> {
  const headers = { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const response = await fetch(values.url + path, { method: "POST", headers, body: JSON.stringify(body) }).catch(() => {
    throw new Error(`No server answers at ${values.url}. Start it with: npm run dev`);
  });
  if (!response.ok) throw new Error(((await response.json()) as any).error.message);
  return response;
}

function show(event: GenieEvent): void {
  if (event.type === "text") process.stdout.write(event.text);
  if (event.type === "tool_end") {
    const problem = event.ok ? "" : `: ${(event.output as any).error?.code}`;
    console.log(`\n  [${event.name} ${event.ok ? "done" : "refused"}${problem}, ${event.ms} ms]`);
  }
  if (event.type === "error") console.log(`\n${event.message}`);
  if (event.type === "done") {
    const { model_calls, tool_calls, input, cached, output, ms } = event.usage;
    console.log(`\n  [${model_calls} model calls, ${tool_calls} tool calls, ${input} tokens in (${cached} cached), ${output} out, ${(ms / 1000).toFixed(1)} s]`);
  }
}

async function main(): Promise<void> {
  const allergens = values.allergens.split(",").map((name) => name.trim()).filter(Boolean);
  const budget = values.budget ? Number(values.budget) : null;
  const { token } = (await (await send("/api/eval/token", { diet: values.diet, allergens, city: values.city, budget })).json()) as any;
  console.log(`Genie is ready. You are a test user in ${values.city}, diet ${values.diet}, allergies: ${allergens.join(", ") || "none"}.`);
  console.log("Press Ctrl+C to leave.");

  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  let conversation_id: string | undefined;
  terminal.setPrompt("\nYou: ");
  terminal.prompt();
  for await (const line of terminal) {
    const message = line.trim();
    if (message) {
      try {
        const response = await send("/api/genie/messages", { message, conversation_id }, token);
        process.stdout.write("\nGenie: ");
        let rest = "";
        for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
          const events = (rest + chunk).split("\n\n");
          rest = events.pop()!;
          for (const text of events) {
            const event = JSON.parse(text.slice("data: ".length));
            if (event.type === "conversation") conversation_id = event.id;
            else show(event);
          }
        }
      } catch (error) {
        console.log(error instanceof Error ? error.message : error);
      }
    }
    terminal.prompt();
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
