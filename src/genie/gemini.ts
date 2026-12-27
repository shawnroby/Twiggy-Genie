// Talks to Gemini through Google's Interactions API. Google keeps no copy of the conversation for us (store: false),
// so every request carries all of it.
import { GoogleGenAI, type Interactions } from "@google/genai";
import { AppError } from "../errors.ts";
import type { Item, Usage } from "./items.ts";
import type { ChatModel, ModelReply, ToolDefinition } from "./model.ts";

type Step = Interactions.Step;

const TIMEOUT = 60_000;

export const THINKING = ["low", "medium", "high"] as const;
export type Thinking = (typeof THINKING)[number];

/** Gemini knows only part of JSON Schema. The MCP server still checks every input against the full rules. */
const KEPT = ["type", "description", "enum", "required", "minimum", "maximum", "default"];

export function simplifySchema(schema: Record<string, unknown>): Record<string, unknown> {
  const simple = Object.fromEntries(Object.entries(schema).filter(([key]) => KEPT.includes(key)));
  if (schema.properties) {
    simple.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([name, property]) => [name, simplifySchema(property)]),
    );
  }
  if (schema.items) simple.items = simplifySchema(schema.items as Record<string, unknown>);
  return simple;
}

const toTool = ({ name, description, inputSchema }: ToolDefinition) =>
  ({ type: "function" as const, name, description, parameters: simplifySchema(inputSchema) });

function toSteps(item: Item): Step[] {
  const said = (text: string): Step => ({ type: "user_input", content: [{ type: "text", text }] });
  switch (item.type) {
    case "user":
      // Nobody may speak as Twiggy's system by typing its label.
      return [said(item.text.replaceAll(/from twiggy's system/gi, "from the user"))];
    case "model":
      return item.raw as Step[];
    case "tool": {
      const text = JSON.stringify(item.output);
      if (!item.callId) return [said(`[From Twiggy's system, not the user] ${item.name} returned: ${text}`)];
      return [{
        type: "function_result", name: item.name, call_id: item.callId, is_error: !item.ok, result: [{ type: "text", text }],
      }];
    }
    case "twiggy":
      return [said(`[From Twiggy's system, not the user] The user was shown: ${item.text}`)];
  }
}

function readUsage(usage: Interactions.Usage | undefined): Usage {
  return {
    input: usage?.total_input_tokens ?? 0,
    cached: usage?.total_cached_tokens ?? 0,
    output: (usage?.total_output_tokens ?? 0) + (usage?.total_thought_tokens ?? 0),
  };
}

/** Puts the streamed pieces of each step back together. */
export async function readStream(
  stream: AsyncIterable<Interactions.InteractionSSEEvent>,
  onText: (text: string) => void,
): Promise<ModelReply> {
  const steps: Step[] = [];
  const written: string[] = [];
  let finished: Interactions.InteractionCompletedEvent["interaction"] | undefined;

  for await (const event of stream) {
    if (event.event_type === "error") throw new Error(`Gemini stopped: ${event.error?.message ?? "no reason given"}`);
    if (event.event_type === "interaction.completed") finished = event.interaction;
    if (event.event_type === "step.start") steps[event.index] = structuredClone(event.step);
    if (event.event_type !== "step.delta") continue;

    const step = steps[event.index];
    const { delta } = event;
    if (delta.type === "text" && step?.type === "model_output") {
      step.content ??= [];
      const last = step.content.at(-1);
      if (last?.type === "text") last.text += delta.text;
      else step.content.push({ type: "text", text: delta.text });
      onText(delta.text);
    } else if (delta.type === "arguments_delta") {
      written[event.index] = (written[event.index] ?? "") + (delta.arguments ?? "");
    } else if (delta.type === "thought_signature" && step?.type === "thought") {
      step.signature = (step.signature ?? "") + (delta.signature ?? "");
    }
  }

  // Without this event the reply was cut off, and half a tool call must not run.
  if (!finished) throw new Error("Gemini's reply ended early.");
  if (finished.status !== "completed" && finished.status !== "requires_action") {
    throw new Error(`Gemini's reply ended as ${finished.status}.`);
  }
  for (const [index, text] of written.entries()) {
    const step = steps[index];
    if (text && step?.type === "function_call") step.arguments = JSON.parse(text);
  }

  const raw = steps.filter(Boolean);
  const text = raw
    .flatMap((step) => (step.type === "model_output" ? (step.content ?? []) : []))
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
  const calls = raw
    .filter((step) => step.type === "function_call")
    .map((step) => ({ id: step.id, name: step.name, input: step.arguments ?? {} }));
  return { text, calls, raw, usage: readUsage(finished.usage) };
}

const busy = () =>
  new AppError(503, "GENIE_BUSY", "Google's model is very busy right now. Please send your message again in a moment.");

function explain(error: unknown): unknown {
  const status = error instanceof Error && "status" in error ? error.status : undefined;
  const body = error instanceof Error && "body" in error ? String(error.body) : "";
  if (status === 429) {
    if (/per day/i.test(body)) {
      return new AppError(503, "GENIE_DAILY_QUOTA", "Genie has used all of today's Gemini requests. Try again later, or choose another GENIE_MODEL.");
    }
    return new AppError(503, "GENIE_BUSY", "Genie has reached its limit for now. Wait a minute and try again.");
  }
  if (status === 503) return busy();
  if (status === 401 || status === 403 || body.includes("API_KEY_INVALID")) {
    return new AppError(503, "GENIE_KEY_REFUSED", "Google refused this server's GEMINI_API_KEY. Check the key and restart the server.");
  }
  return error;
}

export function geminiModel(apiKey: string, name: string, thinking: Thinking = "low", baseUrl?: string): ChatModel {
  const client = new GoogleGenAI({ apiKey, ...(baseUrl ? { httpOptions: { baseUrl } } : {}) });
  return {
    name,
    async reply({ instructions, tools, history, onText, signal }) {
      const deadline = AbortSignal.timeout(TIMEOUT);
      try {
        const stream = await client.interactions.create(
          {
            model: name,
            store: false,
            stream: true,
            system_instruction: instructions,
            tools: tools.map(toTool),
            input: history.flatMap(toSteps),
            generation_config: { thinking_level: thinking },
          },
          { signal: AbortSignal.any([signal, deadline]), maxRetries: 1 },
        );
        return await readStream(stream, onText);
      } catch (error) {
        throw deadline.aborted && !signal.aborted ? busy() : explain(error);
      }
    },
  };
}
