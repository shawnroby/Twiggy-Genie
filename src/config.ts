import { z } from "zod";
import { THINKING, type Thinking } from "./genie/gemini.ts";
import { isLoopback } from "./loopback.ts";

/** Passwords are typed on pages at this address, so it needs https everywhere but on this computer. */
function isPublicUrl(value: string): boolean {
  const url = URL.parse(value);
  if (!url || url.href !== `${url.origin}/`) return false;
  return url.protocol === "https:" || isLoopback(url);
}

const publicUrl = z
  .string()
  .refine(isPublicUrl, "must be an https address with nothing after the host name, or http on localhost")
  .transform((url) => new URL(url).origin);

const schema = z.object({
  DATABASE_URL: z
    .string({ error: "is missing. Copy .env.example to .env and paste your Neon connection strings" })
    .refine((url) => !url.includes("USER:PASSWORD@HOST"), "still holds the example value"),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  PUBLIC_URL: publicUrl.optional(),
  // Render sets this by itself, so PUBLIC_URL is needed there only with your own domain name.
  RENDER_EXTERNAL_URL: publicUrl.optional(),
  EVAL_TOKENS_ENABLED: z.stringbool().default(true),
  SIMULATOR_SPEED: z.coerce.number().positive().max(10_000).default(1),
  MCP_ALLOWED_ORIGINS: z.string().default(""),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  // An empty value in .env means "not set".
  GEMINI_API_KEY: z.string().trim().optional().transform((key) => key || undefined),
  GENIE_MESSAGES_PER_USER: z.coerce.number().int().positive().default(100),
  GENIE_MESSAGES_TOTAL: z.coerce.number().int().positive().default(1000),
  GENIE_THINKING: z.enum(THINKING).default("low"),
  GENIE_MODEL: z.string().trim().min(1).default("gemini-helium"),
});

export type Config = {
  databaseUrl: string;
  port: number;
  /** The address people and apps reach this server at, without a slash at the end. */
  publicUrl: string;
  evalTokensEnabled: boolean;
  /** How many times faster than real life orders move. */
  simulatorSpeed: number;
  /** Websites that may call /mcp from a browser, besides localhost. */
  mcpAllowedOrigins: string[];
  /** Number of proxies in front of the API, so rate limits see the real client address. */
  trustProxy: number;
  /** Without a key, everything works except Genie. */
  geminiApiKey: string | undefined;
  genieModel: string;
  /** More thinking is slower. The rules that must hold are in code, so they don't depend on it. */
  genieThinking: Thinking;
  /** Messages Genie answers in 24 hours. */
  genieDailyMessages: { perUser: number; total: number };
};

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    // Names and reasons only. The values may be secrets.
    const problems = result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`Settings are not valid.\n${problems.join("\n")}`);
  }
  return {
    databaseUrl: result.data.DATABASE_URL,
    port: result.data.PORT,
    publicUrl:
      result.data.PUBLIC_URL ?? result.data.RENDER_EXTERNAL_URL ?? `http://localhost:${result.data.PORT}`,
    evalTokensEnabled: result.data.EVAL_TOKENS_ENABLED,
    simulatorSpeed: result.data.SIMULATOR_SPEED,
    mcpAllowedOrigins: result.data.MCP_ALLOWED_ORIGINS.split(",").map((origin) => origin.trim()).filter(Boolean),
    trustProxy: result.data.TRUST_PROXY,
    geminiApiKey: result.data.GEMINI_API_KEY,
    genieModel: result.data.GENIE_MODEL,
    genieThinking: result.data.GENIE_THINKING,
    genieDailyMessages: { perUser: result.data.GENIE_MESSAGES_PER_USER, total: result.data.GENIE_MESSAGES_TOTAL },
  };
}
