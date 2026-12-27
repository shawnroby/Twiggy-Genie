import { useEffect, useRef, useState } from "react";
import type { GenieEvent, Order, ShownItem } from "../../src/genie/events.ts";
import type { ChatLimits } from "../../src/genie/limits.ts";
import { ApiError, getCart, getLatestChat, getLatestOrder, sendMessage, type Cart, type User } from "./api.ts";

export type ToolItem = Omit<Extract<ShownItem, { type: "tool" }>, "ok" | "ms"> & { ok?: boolean; ms?: number };
export type ChatItem = Exclude<ShownItem, { type: "tool" }> | ToolItem | { type: "error"; text: string };

const EMPTY: Cart = { restaurant: null, items: [], total: 0, eta_minutes: null, problems: [] };
const POLL = 5_000;
export const hasEnded = (order: Order) => order.status === "DELIVERED" || order.status === "CANCELLED";

/** The chat, cart and order of the signed-in user. `onSignedOut` runs when the login is no longer valid. */
export function useGenie(user: User | null, onSignedOut: () => void) {
  const [items, setItems] = useState<ChatItem[]>([]);
  const [waiting, setWaiting] = useState(false);
  const [limits, setLimits] = useState<ChatLimits>({});
  const [cart, setCart] = useState<Cart>(EMPTY);
  const [order, setOrder] = useState<Order | null>(null);
  const [busy, setBusy] = useState(false);
  const conversation = useRef<string>(undefined);
  const reply = useRef<AbortController>(undefined);

  function clear() {
    reply.current?.abort();
    reply.current = conversation.current = undefined;
    setItems([]);
    setWaiting(false);
    setLimits({});
    setBusy(false);
  }

  function failed(error: unknown) {
    if (error instanceof ApiError && error.status === 401) onSignedOut();
  }
  const refresh = () => Promise.all([getCart().then(setCart), getLatestOrder().then(setOrder)]).catch(failed);

  const email = user?.email;
  useEffect(() => {
    clear();
    setCart(EMPTY);
    setOrder(null);
    if (!email) return;
    void refresh();
    let current = true;
    getLatestChat().then((chat) => {
      // A message sent meanwhile has already started a new chat.
      if (!current || !chat || reply.current) return;
      conversation.current = chat.id;
      setItems(chat.items);
      setLimits(chat.limits);
      setWaiting(chat.waiting_for !== null);
    }).catch(failed);
    return () => { current = false; };
  }, [email]);

  const isMoving = order !== null && !hasEnded(order);
  useEffect(() => {
    if (!isMoving) return;
    const timer = setInterval(() => {
      if (!document.hidden) getLatestOrder().then(setOrder).catch(failed);
    }, POLL);
    return () => clearInterval(timer);
  }, [isMoving]);

  function show(event: GenieEvent) {
    switch (event.type) {
      case "text":
        return setItems((all) => {
          const last = all.at(-1);
          if (event.card) return [...all, { type: "genie", text: event.text.trim(), card: event.card }];
          if (last?.type === "genie" && !last.card) return [...all.slice(0, -1), { ...last, text: last.text + event.text }];
          return [...all, { type: "genie", text: event.text }];
        });
      case "tool_start":
        return setItems((all) => [...all, { type: "tool", name: event.name, input: event.input, output: undefined }]);
      case "tool_end":
        if (event.ok && (event.name === "add_to_cart" || event.name === "view_cart")) setCart(event.output as Cart);
        return setItems((all) => {
          const at = all.findLastIndex((item) => item.type === "tool" && item.ok === undefined);
          return all.map((item, index) => index === at ? { ...(item as ToolItem), ok: event.ok, output: event.output, ms: event.ms } : item);
        });
      case "limits":
        return setLimits(event.limits);
      case "waiting_for_yes":
        return setWaiting(true);
      case "error":
        return setItems((all) => [...all, { type: "error", text: event.message }]);
    }
  }

  async function send(message: string) {
    const stop = new AbortController();
    reply.current = stop;
    setBusy(true);
    setWaiting(false);
    setItems((all) => [...all, { type: "user", text: message }]);
    try {
      await sendMessage(message, conversation.current, stop.signal, (event) => {
        if (stop.signal.aborted) return;
        if (event.type === "conversation") conversation.current = event.id;
        else show(event);
      });
    } catch (error) {
      if (reply.current !== stop) return;
      // A tool line that never got its result.
      setItems((all) => all.filter((item) => item.type !== "tool" || item.ok !== undefined));
      if (!stop.signal.aborted) {
        failed(error);
        const text = error instanceof ApiError ? error.message : "The connection was lost. Please send your message again.";
        setItems((all) => [...all, { type: "error", text }]);
      }
    }
    if (reply.current !== stop) return;
    setBusy(false);
    await refresh();
  }

  return {
    items, waiting, limits, cart, order, busy, send, setOrder,
    stop: () => reply.current?.abort(),
    newChat: clear,
  };
}
