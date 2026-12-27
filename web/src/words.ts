// Plain words for what Genie did and which limits it uses.
import type { OrderStatus } from "../../src/genie/events.ts";
import type { ChatLimits } from "../../src/genie/limits.ts";
import type { User } from "./api.ts";

export const rupees = (amount: number) => `₹${amount.toLocaleString("en-IN")}`;
export const clock = (time: string) => new Date(time).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
const plain = (name: string) => name.replaceAll("_", " ");

export const DIETS = { jain: "Jain", veg: "Vegetarian", eggetarian: "Vegetarian and egg", nonveg: "Non-vegetarian" } as const;
export const ALLERGENS = ["dairy", "egg", "gluten", "peanut", "shellfish", "soy", "tree_nut"].map((id) => ({ id, name: plain(id) }));
export const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];

export const STEPS: [OrderStatus, string][] = [
  ["PLACED", "Placed"], ["ACCEPTED", "Accepted"], ["PREPARING", "Preparing"], ["OUT_FOR_DELIVERY", "Out for delivery"], ["DELIVERED", "Delivered"],
];
export const HEADINGS: Record<OrderStatus, string> = {
  PLACED: "Order placed", ACCEPTED: "Order accepted", PREPARING: "Preparing your order", OUT_FOR_DELIVERY: "On its way",
  DELIVERED: "Delivered", CANCELLED: "Order cancelled",
};

export function describeTool(name: string, input: any, output: any, ok: boolean | undefined): string {
  if (ok === false) {
    if (output?.error?.code === "TOO_LITTLE_FOOD") return `Checked the portions: ${output.error.message}`;
    const reason = output?.error?.message ?? "No answer from Twiggy.";
    return `${({ add_to_cart: "Not added", preview_order: "Can't order this yet", place_order: "Not placed" } as Record<string, string>)[name] ?? "Refused"}: ${reason}`;
  }
  const done = ok === true;
  switch (name) {
    case "search_restaurants": {
      const wanted = [
        input.q && `“${input.q}”`, input.cuisine, input.diet, input.min_spice >= 3 && "spicy", input.max_price && `up to ${rupees(input.max_price)}`,
        input.max_eta && `within ${input.max_eta} min`, input.avoid_allergens?.length > 0 && `no ${input.avoid_allergens.map(plain).join(", ")}`,
      ].filter(Boolean).join(", ");
      const found = done ? `. ${output.total_restaurants} ${output.total_restaurants === 1 ? "restaurant" : "restaurants"} found` : "";
      return `${done ? "Searched" : "Searching"} dishes${wanted ? `: ${wanted}` : ""}${found}`;
    }
    case "get_menu": return done ? `Read the menu of ${output.restaurant.name}` : "Reading the menu";
    case "add_to_cart": {
      if (!done) return "Changing the cart";
      const line = output.items.find((item: any) => item.dish_id === String(input.dish_id).trim().toUpperCase());
      if (!line) return "Removed a dish from the cart";
      return input.set_quantity ? `Set ${line.name} to ${line.quantity}` : `Added ${line.name} to the cart`;
    }
    case "view_cart": return done ? "Checked the cart" : "Checking the cart";
    case "preview_order": return done ? "Checked price, diet, allergens and delivery" : "Checking the order";
    case "place_order": return done ? "Placed the order" : "Placing the order";
    case "track_order": return done ? "Checked the order status" : "Checking the order status";
    case "cancel_order": return output?.waiting_for_user ? "Found the order to cancel" : done ? "Cancelled the order" : "Cancelling the order";
    case "ask_to_raise_limit": return "Checked your limits";
    default: return name;
  }
}

/** The profile and what was said in this chat, as the code applies them. */
export function limitsInUse(user: User, chat: ChatLimits): string[] {
  const strictness = ["nonveg", "eggetarian", "veg", "jain"] as const;
  const diet = strictness[Math.max(strictness.indexOf(user.diet), strictness.indexOf(chat.diet ?? "nonveg"))]!;
  const avoid = [...new Set([...user.allergens, ...(chat.avoid_allergens ?? [])])];
  const total = chat.max_total ?? user.budget;
  return [
    chat.people && `For ${chat.people} ${chat.people === 1 ? "person" : "people"}`,
    diet !== "nonveg" && DIETS[diet], ...avoid.map((name) => `No ${plain(name)}`), total != null && `Up to ${rupees(total)}`,
    chat.max_price && `Dishes up to ${rupees(chat.max_price)}`, chat.max_eta && `Within ${chat.max_eta} min`,
    ...(chat.untracked ?? []).map((name) => `Can't check: ${name}`),
  ].filter((limit) => typeof limit === "string");
}
