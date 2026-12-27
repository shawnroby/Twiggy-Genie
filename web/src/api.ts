import type { GenieEvent, Line, Order, ShownConversation } from "../../src/genie/events.ts";

export type User = {
  email: string; diet: "jain" | "veg" | "eggetarian" | "nonveg"; allergens: string[]; budget: number | null; city: string; address: string | null;
};
export type Cart = {
  restaurant: { name: string; is_open: boolean } | null; items: (Line & { suitable: boolean })[]; total: number;
  eta_minutes: number | null; problems: { message: string }[];
};

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The login is in a cookie that the browser adds by itself. */
async function call(path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
  const response = await fetch(`/api${path}`, body === undefined ? { signal } : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal,
  }).catch((error: unknown) => {
    if (signal?.aborted) throw error;
    throw new ApiError(0, "Twiggy can't be reached. Check your connection and try again.");
  });
  if (response.ok) return response;
  const problem = await response.json().catch(() => undefined);
  throw new ApiError(response.status, problem?.error?.message ?? "Something went wrong. Please try again.");
}
const read = async <T>(path: string, body?: unknown): Promise<T> => (await call(path, body)).json();

export const getUser = async () => (await read<{ user: User | null }>("/session")).user;
export const logIn = async (form: object) => (await read<{ user: User }>("/session/login", form)).user;
export const signUp = async (form: object) => (await read<{ user: User }>("/session/signup", form)).user;
export const logOut = () => call("/session/logout", {});
export const getCart = () => read<Cart>("/cart");
export const getLatestOrder = async () => (await read<{ orders: Order[] }>("/orders")).orders[0] ?? null;
export const cancelOrder = (id: string) => read<Order>(`/orders/${id}/cancel`, {});
export const getLatestChat = async () => (await read<{ conversation: ShownConversation | null }>("/genie/conversations/latest")).conversation;

export async function sendMessage(
  message: string, conversation_id: string | undefined, signal: AbortSignal,
  onEvent: (event: GenieEvent | { type: "conversation"; id: string }) => void,
): Promise<void> {
  const response = await call("/genie/messages", { message, conversation_id }, signal);
  let rest = "";
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    const events = (rest + part.value).split("\n\n");
    rest = events.pop()!;
    for (const event of events) onEvent(JSON.parse(event.slice("data: ".length)));
  }
}
