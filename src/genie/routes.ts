import { Router } from "express";
import { z } from "zod";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { AppError, parseInput } from "../errors.ts";
import { limitPerMinute } from "../rate-limit.ts";
import { answer } from "./agent.ts";
import {
  checkDailyLimit, latestConversation, releaseConversation, showConversation, startConversation, takeConversation,
} from "./conversations.ts";
import type { GenieEvent } from "./events.ts";
import type { ChatModel } from "./model.ts";
import { connectTools } from "./tools.ts";

const messageInput = z.strictObject({
  message: z.string().trim().min(1).max(2000),
  /** Left out to start a new conversation. */
  conversation_id: z.uuid().optional(),
});

/** Needs `requireUser` first. Without a model, every route says that Genie is not set up. */
export function genieRoutes(db: Db, config: Config, model: ChatModel | undefined): Router {
  const router = Router();

  /** Answers as a stream of server-sent events. Each one holds a `GenieEvent`, after a first one with the conversation's id. */
  router.post("/genie/messages", limitPerMinute(20, (res) => res.locals.user.id), async (req, res) => {
    if (!model) throw new AppError(503, "GENIE_NOT_SET_UP", "Genie needs a GEMINI_API_KEY on this server.");
    const { message, conversation_id: id } = parseInput(messageInput, req.body);
    const { user, token } = res.locals;
    await checkDailyLimit(db, user, config.genieDailyMessages);
    const conversation = id ? await takeConversation(db, user, id, model.name) : await startConversation(db, user, model.name);

    // Closing the page or pressing Stop ends the model's work. A tool that already started still finishes.
    const stopped = new AbortController();
    res.on("close", () => stopped.abort());
    const emit = (event: GenieEvent | { type: "conversation"; id: string }) => {
      if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    let tools: Awaited<ReturnType<typeof connectTools>> | undefined;
    try {
      // This same server, so nothing leaves the computer it runs on.
      tools = await connectTools(`http://127.0.0.1:${req.socket.localPort}/mcp`, token);
      // Proxies must not hold the stream back.
      res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
      emit({ type: "conversation", id: conversation.id });
      await answer({ db, user, conversation, model, tools, message, emit, signal: stopped.signal });
    } finally {
      await tools?.close().catch(() => {});
      await releaseConversation(db, conversation.id);
    }
    res.end();
  });

  router.get("/genie/conversations/latest", async (_req, res) => {
    res.json({ conversation: model ? await latestConversation(db, res.locals.user, model.name) : null });
  });

  router.get("/genie/conversations/:id", async (req, res) => {
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success) throw new AppError(404, "CONVERSATION_NOT_FOUND", "There is no such conversation.");
    res.json(await showConversation(db, res.locals.user, id.data));
  });

  return router;
}
