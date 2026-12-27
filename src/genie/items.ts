// What a saved conversation is made of. No model provider's own format appears here, except in `raw`.
import type { Card } from "./events.ts";

export type Usage = { input: number; cached: number; output: number };

export type ToolCall = { id: string; name: string; input: Record<string, unknown> };

export type Item =
  | { type: "user"; text: string }
  /** `raw` is the model's reply exactly as it came. The provider needs it back unchanged on the next request. */
  | { type: "model"; text: string; calls: ToolCall[]; raw: unknown; usage: Usage; ms: number }
  /** `callId` is missing when our own code made the call, not the model. */
  | { type: "tool"; callId?: string; name: string; input: Record<string, unknown>; ok: boolean; output: unknown; ms: number }
  /** Written by our code, not by the model. The user sees `text` as part of Genie's reply. The model gets `forModel` if set. */
  | { type: "twiggy"; text: string; forModel?: string; card?: Card };

/** What waits for the user's yes. */
export type Pending =
  | { action: "place"; confirmationId: string; total: number; large: boolean; askedTwice: boolean }
  | { action: "cancel"; orderId: string }
  | { action: "raise"; max_total?: number; max_eta?: number };
