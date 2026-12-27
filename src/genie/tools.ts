// Genie uses Twiggy through the same /mcp address as Claude or ChatGPT, with the user's own token.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { ToolDefinition } from "./model.ts";

export type ToolResult = { ok: boolean; output: unknown };
export type Tools = Awaited<ReturnType<typeof connectTools>>;

export async function connectTools(mcpUrl: string, token: string) {
  const client = new Client({ name: "genie", version: "1.0.0" });
  const requestInit = { headers: { authorization: `Bearer ${token}` } };
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit }));

  return {
    async list(): Promise<ToolDefinition[]> {
      const { tools } = await client.listTools();
      return tools.map(({ name, description = "", inputSchema }) => ({ name, description, inputSchema }));
    },

    /** A refusal from Twiggy is a normal result, which the model can explain. */
    async call(name: string, input: Record<string, unknown>): Promise<ToolResult> {
      const result = await client.callTool({ name, arguments: input });
      const [first] = result.content;
      const text = first?.type === "text" ? first.text : "";
      if (!result.isError) return { ok: true, output: result.structuredContent };
      try {
        return { ok: false, output: JSON.parse(text) };
      } catch {
        // The MCP library itself writes plain text when an input does not fit a tool.
        return { ok: false, output: { error: { code: "INVALID_INPUT", message: text } } };
      }
    },

    close: () => client.close(),
  };
}
