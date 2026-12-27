// What the user's screen receives while Genie works. The web app and the server share this file.
import type { ChatLimits } from "./limits.ts";
import type { Pending, Usage } from "./items.ts";

export type Line = { dish_id: string; name: string; quantity: number; unit_price: number; line_total: number };

export type Preview = {
  confirmation_id: string; expires_at: string; total: number; eta_minutes: number; needs_second_confirmation: boolean;
  restaurant: { id: string; name: string }; items: Line[]; delivery: { address: string | null; city: string };
};

export type OrderStatus = "PLACED" | "ACCEPTED" | "PREPARING" | "OUT_FOR_DELIVERY" | "DELIVERED" | "CANCELLED";
export type Order = {
  id: string; status: OrderStatus; can_cancel: boolean; restaurant: { id: string; name: string }; items: Line[]; total: number;
  delivery_address: string | null; placed_at: string; estimated_delivery_at: string | null; history: { status: OrderStatus; at: string }[];
};

/** Something our code says that a screen can draw better than plain text. */
export type Card =
  | { kind: "preview"; preview: Preview; warning?: string }
  | { kind: "large"; total: number }
  | { kind: "raise"; max_total?: number; max_eta?: number }
  | { kind: "cancel"; order: Order }
  | { kind: "placed"; order: Order }
  | { kind: "warning" };

export type GenieEvent =
  /** With a `card`, `text` says the same in words, for screens without cards. */
  | { type: "text"; text: string; card?: Card }
  | { type: "limits"; limits: ChatLimits }
  | { type: "tool_start"; name: string; input: Record<string, unknown> }
  | { type: "tool_end"; name: string; ok: boolean; output: unknown; ms: number }
  /** The next message may be a yes to this. */
  | { type: "waiting_for_yes"; action: Pending["action"] }
  | { type: "error"; code: string; message: string }
  | { type: "done"; usage: Usage & { model_calls: number; tool_calls: number; ms: number } };

export type ShownItem =
  | { type: "user"; text: string }
  | { type: "genie"; text: string; card?: Card }
  | { type: "tool"; name: string; input: Record<string, unknown>; ok: boolean; output: unknown; ms: number };

export type ShownConversation = { id: string; waiting_for: Pending["action"] | null; limits: ChatLimits; items: ShownItem[] };
