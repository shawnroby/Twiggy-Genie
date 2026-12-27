// Answers one message: asks the model, runs the tools it wants, and repeats until it has nothing left to do.
import { eq } from "drizzle-orm";
import type { User } from "../accounts/profile.ts";
import { dishProblems, needsOf } from "../catalogue/rules.ts";
import type { Db } from "../db/client.ts";
import { dishes } from "../db/schema.ts";
import { AppError, logError } from "../errors.ts";
import { isYes } from "./confirm.ts";
import { loadItems, saveItems, setLimits, setPending, type Conversation } from "./conversations.ts";
import type { Card, GenieEvent, Line, Order, Preview } from "./events.ts";
import { instructionsFor } from "./instructions.ts";
import type { Item, Pending, ToolCall, Usage } from "./items.ts";
import {
  ADDRESS_WARNING, afterOrder, allergensSent, applyLimits, asksOtherAddress, describeLimits, mergeLimits, readLimits, totalLimit, untrackedWarning, type ChatLimits,
} from "./limits.ts";
import type { ChatModel, ToolDefinition } from "./model.ts";
import { tooLittle } from "./portions.ts";
import type { Tools, ToolResult } from "./tools.ts";

const MAX_MODEL_CALLS = 10;
const MAX_TOOL_CALLS = 15;
/** No new model call starts after this. It keeps a reply well inside the time a conversation is held. */
const MAX_TIME = 120_000;

/** Our code calls this one, after the user's yes. The model is not told about it, and may not call it either. */
const PLACE = "place_order";

/** A preview counts only if nothing changed the cart after it. */
const CHANGES = new Set(["add_to_cart", "preview_order", "cancel_order", "ask_to_raise_limit"]);

/** Genie's own tool. The model can ask for more money or time, and only the user can give it. */
const ASK_TO_RAISE: ToolDefinition = {
  name: "ask_to_raise_limit",
  description:
    "Ask the user to raise their price or time limit, when their own request can't be met within it. Send the smallest value " +
    "that works. Twiggy asks the user, and nothing changes unless they say yes.",
  inputSchema: {
    type: "object",
    properties: {
      max_total: { type: "number", description: "The new highest order total, in rupees" },
      max_eta: { type: "number", description: "The new longest delivery time, in minutes" },
    },
  },
};

/** Only a question about the request counts, not an offer after a search. */
const asksQuestion = (item: Item | undefined) => item?.type === "model" && item.calls.length === 0 && item.text.includes("?");

type Turn = {
  db: Db; user: User; conversation: Conversation; model: ChatModel; tools: Tools;
  message: string; emit: (event: GenieEvent) => void; signal: AbortSignal;
};

const refusal = (code: string, message: string): ToolResult => ({ ok: false, output: { error: { code, message } } });

/** Restaurants write their own names. One line of normal length can't pass for a part of our preview. */
const clean = (name: string) => name.replace(/\s+/g, " ").trim().slice(0, 80);

const messageOf = (output: unknown): string =>
  (output as { error?: { message?: string } } | undefined)?.error?.message ?? "Something went wrong.";

/** Every Twiggy city uses India's time. The model would otherwise repeat the UTC time it is given. */
const indianTime = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

/** The model does not need to know where the user lives, and gets restaurants' names on one line. */
function forModel(item: Item): Item {
  if (item.type === "twiggy") return { type: "twiggy", text: item.forModel ?? item.text };
  if (item.type !== "tool") return item;
  const output = JSON.parse(JSON.stringify(item.output ?? null, (key, value) => {
    if ((key === "address" || key === "delivery_address") && value !== null) return "saved in the profile";
    if (typeof value === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value)) return indianTime.format(new Date(value));
    return key === "name" && typeof value === "string" ? clean(value) : value;
  }));
  return { ...item, output };
}

const amount = (rupees: number) => `₹${rupees.toLocaleString("en-IN")}`;
const listed = (items: Line[]) => items.map((line) => `${line.quantity} × ${clean(line.name)}, ${amount(line.line_total)}`).join("\n");

const previewText = (preview: Preview, warning?: string) => `Please check your order from ${clean(preview.restaurant.name)}:
${listed(preview.items)}
Total: ${amount(preview.total)}
Delivery: about ${preview.eta_minutes} minutes, to ${preview.delivery.address ?? `${preview.delivery.city} (no address saved)`}
${warning ? `\n${warning}\n` : ""}
Shall I place this order? Reply "yes" to confirm.`;

const secondText = (total: number) =>
  `This order is above ₹2,000. The total is ${amount(total)}, and nothing has been ordered yet. Reply "yes" once more to place it.`;

const cancelText = (order: Order) => `This will cancel your order from ${clean(order.restaurant.name)}:
${listed(order.items)}
Total: ${amount(order.total)}

Shall I cancel it? Reply "yes" to confirm.`;

const raiseText = ({ max_total, max_eta }: { max_total?: number; max_eta?: number }) => {
  const wanted = [max_total && `up to ${amount(max_total)}`, max_eta && `up to ${max_eta} minutes for delivery`].filter(Boolean);
  return `This needs ${wanted.join(" and ")}, which is over your limit. Shall I raise the limit? Reply "yes" to confirm.`;
};

export async function answer({ db, user, conversation, model, tools, message, emit, signal }: Turn): Promise<void> {
  const started = Date.now();
  const history = await loadItems(db, conversation.id);
  let limits: ChatLimits = conversation.limits;
  /** What the model should know about this one message. */
  let now = "";
  let portionsChecked = false;
  const usage = { input: 0, cached: 0, output: 0, model_calls: 0, tool_calls: 0 };

  async function save(...items: Item[]): Promise<void> {
    await saveItems(db, conversation.id, history.length, items);
    history.push(...items);
  }

  async function changeLimits(next: ChatLimits): Promise<void> {
    if (JSON.stringify(next) === JSON.stringify(limits)) return;
    limits = next;
    await setLimits(db, conversation.id, limits);
    emit({ type: "limits", limits });
  }

  async function runTool(name: string, input: Record<string, unknown>, run: () => Promise<ToolResult>, callId?: string) {
    emit({ type: "tool_start", name, input });
    const from = Date.now();
    usage.tool_calls += 1;
    const { ok, output } = await run().catch((error: unknown) => {
      logError(error);
      return refusal("INTERNAL_ERROR", "Twiggy did not answer. Try again.");
    });
    const ms = Date.now() - from;
    emit({ type: "tool_end", name, ok, output, ms });
    return { type: "tool" as const, ...(callId ? { callId } : {}), name, input, ok, output, ms };
  }

  /** Words from our code, so they are always there and always right. */
  async function say(text: string, pending: Pending | null, { spaced = false, forModel, card }: { spaced?: boolean; forModel?: string; card?: Card } = {}) {
    const shown = card ? { card } : {};
    emit({ type: "text", text: spaced ? `\n\n${text}` : text, ...shown });
    await save({ type: "twiggy", text, ...(forModel ? { forModel } : {}), ...shown });
    await setPending(db, conversation.id, pending);
    if (pending) emit({ type: "waiting_for_yes", action: pending.action });
  }

  /** The user said yes to what we showed last. Returns false if it could not be done, so the model can help. */
  async function doConfirmed(pending: Pending): Promise<boolean> {
    if (pending.action === "raise") {
      const { action: _action, ...raised } = pending;
      await changeLimits({ ...limits, ...raised });
      now = "The user has just agreed to raise the limit. Carry on with their request, and preview the order.";
      return false;
    }
    if (pending.action === "place") {
      if (pending.large && !pending.askedTwice) {
        await say(secondText(pending.total), { ...pending, askedTwice: true }, { card: { kind: "large", total: pending.total } });
        return true;
      }
      const input = { confirmation_id: pending.confirmationId, confirm_large_order: pending.large };
      const result = await runTool(PLACE, input, () => tools.call(PLACE, input));
      await save(result);
      if (!result.ok) return false;
      const { order } = result.output as { order: Order };
      await changeLimits(afterOrder(limits));
      await say(
        `Your order from ${clean(order.restaurant.name)} is placed. The total is ${amount(order.total)}. You can cancel it until cooking starts.`,
        null, { card: { kind: "placed", order } },
      );
      return true;
    }
    const input = { order_id: pending.orderId };
    const result = await runTool("cancel_order", input, () => tools.call("cancel_order", input));
    await save(result);
    await say(result.ok ? "Your order is cancelled." : `I could not cancel it. ${messageOf(result.output)}`, null);
    return true;
  }

  /** The API knows the profile. This check adds what the user said only in this chat. */
  async function checkDish(input: Record<string, unknown>): Promise<ToolResult | undefined> {
    if (input.quantity === 0 || typeof input.dish_id !== "string" || !(limits.diet || limits.avoid_allergens)) return undefined;
    const [dish] = await db.select().from(dishes).where(eq(dishes.id, input.dish_id.trim().toUpperCase()));
    const problems = dish ? dishProblems(dish, needsOf(user, limits)) : [];
    return problems[0] && refusal(problems[0].code, problems.map((problem) => problem.message).join(" "));
  }

  /** Stops the first preview with too little food, so the model looks again. The user may want exactly that, so the second one passes. */
  async function checkPortions(): Promise<ToolResult | undefined> {
    if (portionsChecked || !limits.people || limits.people < 2) return undefined;
    const cart = await tools.call("view_cart", {});
    const short = cart.ok && tooLittle((cart.output as { items: Line[] }).items, limits.people);
    if (!short) return undefined;
    portionsChecked = true;
    return { ok: false, output: {
      error: { code: "TOO_LITTLE_FOOD", message: short },
      what_to_do: "If the user asked for exactly this amount, preview again. If not, correct the quantities with add_to_cart and then preview.",
    } };
  }

  function askToRaise(input: Record<string, unknown>): ToolResult {
    const above = (value: unknown, limit: number | undefined, most: number) =>
      typeof value === "number" && limit !== undefined && value > limit && value <= most ? { value } : undefined;
    const total = above(input.max_total, totalLimit(limits, user), 1_000_000);
    const eta = above(input.max_eta, limits.max_eta, 999);
    if (!total && !eta) return refusal("NOT_NEEDED", `That is within the limits, which are: ${describeLimits(limits)}.`);
    return {
      ok: true,
      output: { waiting_for_user: true, ...(total ? { max_total: total.value } : {}), ...(eta ? { max_eta: eta.value } : {}) },
    };
  }

  /** Runs what the model asked for, except that nothing is placed or cancelled without the user's yes. */
  async function runModelCall(call: ToolCall, allowed: Set<string>): Promise<ToolResult> {
    if (!allowed.has(call.name)) return refusal("UNKNOWN_TOOL", `There is no tool called ${call.name}.`);
    if (usage.tool_calls > MAX_TOOL_CALLS) return refusal("TOO_MANY_CALLS", "Stop using tools, and tell the user what you found.");
    if (call.name === ASK_TO_RAISE.name) return askToRaise(call.input);
    if (call.name === "add_to_cart") return (await checkDish(call.input)) ?? tools.call(call.name, call.input);
    if (call.name === "preview_order") return (await checkPortions()) ?? tools.call(call.name, call.input);
    if (call.name !== "cancel_order") return tools.call(call.name, call.input);

    const found = await tools.call("track_order", call.input);
    if (!found.ok) return found;
    const order = found.output as Order;
    if (!order.can_cancel) return refusal("TOO_LATE_TO_CANCEL", `The order can no longer be cancelled. It is ${order.status}.`);
    return { ok: true, output: { waiting_for_user: true, order } };
  }

  /** Reads what the message says about limits, before the model does. */
  async function noteLimits(answersQuestion: boolean): Promise<void> {
    const before = limits;
    await changeLimits(mergeLimits(limits, readLimits(message)));
    if (answersQuestion) {
      now = "The user has just answered your question. If they want to order, do not ask another one: choose sensible defaults and preview the order.";
    }

    const news = (limits.untracked ?? []).filter((name) => !before.untracked?.includes(name));
    const warnings = [...(news.length > 0 ? [untrackedWarning(news)] : []), ...(asksOtherAddress(message) ? [ADDRESS_WARNING] : [])];
    for (const warning of warnings) {
      await say(warning, null, { card: { kind: "warning" } });
      emit({ type: "text", text: "\n\n" });
    }
  }

  async function askModel(): Promise<void> {
    const offered = [...(await tools.list()).filter((tool) => tool.name !== PLACE), ASK_TO_RAISE];
    const allowed = new Set(offered.map((tool) => tool.name));

    while (usage.model_calls < MAX_MODEL_CALLS && Date.now() - started < MAX_TIME) {
      const from = Date.now();
      usage.model_calls += 1;
      const reply = await model.reply({
        instructions: instructionsFor(user, limits, now), tools: offered, history: history.map(forModel), signal,
        onText: (text) => emit({ type: "text", text }),
      });
      usage.input += reply.usage.input;
      usage.cached += reply.usage.cached;
      usage.output += reply.usage.output;

      const results: (Item & { type: "tool" })[] = [];
      for (const call of reply.calls) {
        const avoid_allergens = allergensSent(call.input);
        if (avoid_allergens.length > 0) await changeLimits(mergeLimits(limits, { avoid_allergens }));
        const input = applyLimits(call.name, call.input, limits, user);
        results.push(await runTool(call.name, input, () => runModelCall({ ...call, input }, allowed), call.id));
      }
      // A tool call without its result would make the conversation unreadable to the model, so they are saved together.
      await save({ type: "model", ...reply, ms: Date.now() - from }, ...results);

      if (reply.calls.length === 0) {
        if (!reply.text.trim()) await say("Sorry, I could not find an answer. Could you say that another way?", null);
        return;
      }

      // Once there is something to confirm, our code asks, and the model has no more turns to change it.
      const last = results.findLast((result) => result.ok && CHANGES.has(result.name));
      const spaced = reply.text.trim() !== "";
      if (last?.name === "preview_order") {
        const preview = last.output as Preview;
        const warning = limits.untracked && `Not checked for ${limits.untracked.join(", ")}, because Twiggy has no information about it. Please ask the restaurant before you eat.`;
        return say(previewText(preview, warning), {
          action: "place", confirmationId: preview.confirmation_id, total: preview.total,
          large: preview.needs_second_confirmation, askedTwice: false,
        }, { spaced, forModel: "the preview above, with the question whether to place this order", card: { kind: "preview", preview, ...(warning ? { warning } : {}) } });
      }
      if (last?.name === "cancel_order") {
        const { order } = last.output as { order: Order };
        return say(cancelText(order), { action: "cancel", orderId: order.id }, { spaced, card: { kind: "cancel", order } });
      }
      if (last?.name === ASK_TO_RAISE.name) {
        const { waiting_for_user: _waiting, ...raised } = last.output as { waiting_for_user: true; max_total?: number; max_eta?: number };
        return say(raiseText(raised), { action: "raise", ...raised }, { spaced, card: { kind: "raise", ...raised } });
      }
      if (signal.aborted) return;
      if (reply.text.trim()) emit({ type: "text", text: "\n\n" });
    }
    await say("Sorry, this is taking too many steps. Could you ask for something more specific?", null);
  }

  try {
    const { pending } = conversation;
    const answersQuestion = asksQuestion(history.at(-1));
    await save({ type: "user", text: message });
    // A yes counts only straight after the question. Any other message ends the wait.
    if (pending) await setPending(db, conversation.id, null);
    const confirmed = pending !== null && isYes(message, pending.action);
    if (!confirmed) await noteLimits(answersQuestion);
    if (!(confirmed && (await doConfirmed(pending)))) await askModel();
  } catch (error) {
    if (signal.aborted) return;
    const known = error instanceof AppError ? error : undefined;
    if (!known) logError(error);
    emit({
      type: "error", code: known?.code ?? "GENIE_FAILED",
      message: known?.message ?? "Genie could not answer just now. Please try again.",
    });
  }
  emit({ type: "done", usage: { ...usage, ms: Date.now() - started } });
}
