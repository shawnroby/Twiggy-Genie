// The one thing Genie needs from a language model. Another provider only has to supply this.
import type { Item, ToolCall, Usage } from "./items.ts";

export type ToolDefinition = { name: string; description: string; inputSchema: Record<string, unknown> };

export type ModelRequest = {
  instructions: string;
  tools: ToolDefinition[];
  history: Item[];
  /** Receives the reply's text while it is being written. */
  onText: (text: string) => void;
  signal: AbortSignal;
};

export type ModelReply = { text: string; calls: ToolCall[]; raw: unknown; usage: Usage };

export type ChatModel = { name: string; reply: (request: ModelRequest) => Promise<ModelReply> };
