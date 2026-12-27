import { and, asc, desc, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import type { User } from "../accounts/profile.ts";
import type { Db } from "../db/client.ts";
import { genieConversations, genieItems } from "../db/schema.ts";
import { AppError } from "../errors.ts";
import type { ShownConversation, ShownItem } from "./events.ts";
import type { Item, Pending } from "./items.ts";
import type { ChatLimits } from "./limits.ts";

export type Conversation = typeof genieConversations.$inferSelect;

/** Longer than any reply may take. */
const BUSY_FOR = sql`now() + interval '5 minutes'`;

const notFound = () => new AppError(404, "CONVERSATION_NOT_FOUND", "There is no such conversation.");

export async function startConversation(db: Db, user: User, model: string): Promise<Conversation> {
  const [created] = await db.insert(genieConversations).values({ userId: user.id, model, busyUntil: BUSY_FOR }).returning();
  return created!;
}

/** Takes the conversation for one reply. `release` gives it back. */
export async function takeConversation(db: Db, user: User, id: string, model: string): Promise<Conversation> {
  const mine = and(eq(genieConversations.id, id), eq(genieConversations.userId, user.id));
  const [found] = await db.select().from(genieConversations).where(mine);
  if (!found) throw notFound();
  if (found.model !== model) {
    throw new AppError(409, "MODEL_CHANGED", "Genie has been updated since this chat began. Start a new chat.");
  }
  const [taken] = await db
    .update(genieConversations)
    .set({ busyUntil: BUSY_FOR })
    .where(and(mine, or(isNull(genieConversations.busyUntil), lt(genieConversations.busyUntil, sql`now()`))))
    .returning();
  if (!taken) throw new AppError(409, "CONVERSATION_BUSY", "Genie is still answering your last message.");
  return taken;
}

export async function releaseConversation(db: Db, id: string): Promise<void> {
  await db.update(genieConversations).set({ busyUntil: null, updatedAt: sql`now()` }).where(eq(genieConversations.id, id));
}

export async function setPending(db: Db, id: string, pending: Pending | null): Promise<void> {
  await db.update(genieConversations).set({ pending }).where(eq(genieConversations.id, id));
}

export async function setLimits(db: Db, id: string, limits: ChatLimits): Promise<void> {
  await db.update(genieConversations).set({ limits }).where(eq(genieConversations.id, id));
}

/** Sign-up is open to anyone, so this caps what one person, and everyone together, can spend on the model in a day. */
export async function checkDailyLimit(db: Db, user: User, max: { perUser: number; total: number }): Promise<void> {
  const [counted] = await db
    .select({
      total: sql<number>`count(*)::int`,
      own: sql<number>`(count(*) FILTER (WHERE ${genieConversations.userId} = ${user.id}))::int`,
    })
    .from(genieItems)
    .innerJoin(genieConversations, eq(genieConversations.id, genieItems.conversationId))
    .where(and(sql`${genieItems.item}->>'type' = 'user'`, gt(genieItems.createdAt, sql`now() - interval '1 day'`)));
  if (counted!.own >= max.perUser) {
    throw new AppError(429, "DAILY_LIMIT", "You have reached today's limit of messages to Genie. Please come back tomorrow.");
  }
  if (counted!.total >= max.total) {
    throw new AppError(429, "DAILY_LIMIT", "Genie has reached its limit for today. Please come back tomorrow.");
  }
}

export async function loadItems(db: Db, id: string): Promise<Item[]> {
  const rows = await db
    .select({ item: genieItems.item })
    .from(genieItems)
    .where(eq(genieItems.conversationId, id))
    .orderBy(asc(genieItems.position));
  return rows.map((row) => row.item);
}

export async function saveItems(db: Db, id: string, position: number, items: Item[]): Promise<void> {
  await db.insert(genieItems).values(items.map((item, index) => ({ conversationId: id, position: position + index, item })));
}

/** For showing a conversation again. The model's raw reply and the token counts stay on the server. */
async function show(db: Db, found: Conversation): Promise<ShownConversation> {
  const items = (await loadItems(db, found.id)).flatMap((item): ShownItem[] => {
    if (item.type === "user") return [{ type: "user", text: item.text }];
    if (item.type === "tool") return [{ type: "tool", name: item.name, input: item.input, ok: item.ok, output: item.output, ms: item.ms }];
    if (!item.text) return [];
    return [{ type: "genie", text: item.text, ...(item.type === "twiggy" && item.card ? { card: item.card } : {}) }];
  });
  return { id: found.id, waiting_for: found.pending?.action ?? null, limits: found.limits, items };
}

export async function showConversation(db: Db, user: User, id: string): Promise<ShownConversation> {
  const [found] = await db
    .select()
    .from(genieConversations)
    .where(and(eq(genieConversations.id, id), eq(genieConversations.userId, user.id)));
  if (!found) throw notFound();
  return show(db, found);
}

/** The chat to continue after a page refresh, unless it is old or belongs to another model. */
export async function latestConversation(db: Db, user: User, model: string): Promise<ShownConversation | null> {
  const [found] = await db
    .select()
    .from(genieConversations)
    .where(and(
      eq(genieConversations.userId, user.id), eq(genieConversations.model, model),
      gt(genieConversations.updatedAt, sql`now() - interval '1 day'`),
    ))
    .orderBy(desc(genieConversations.updatedAt))
    .limit(1);
  return found ? show(db, found) : null;
}
