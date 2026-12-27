// Decides, without the model, whether the user said yes. Anything unclear is not a yes.
import type { Pending } from "./items.ts";

const YES = ["yes", "y", "yeah", "yep", "yup", "yes please", "confirm", "confirmed", "i confirm", "yes i confirm", "yes confirm",
  "yes go ahead", "go ahead", "yes do it", "do it", "haan", "haan ji", "ji haan"];

const PLACE = ["place it", "place order", "place the order", "place my order", "order it"];
const CANCEL = ["cancel it", "cancel order", "cancel the order", "cancel my order"];

const RAISE = ["raise it", "raise the limit", "raise my limit"];

const PHRASES = {
  place: new Set([...YES, ...PLACE, ...PLACE.map((phrase) => `yes ${phrase}`)]),
  cancel: new Set([...YES, ...CANCEL, ...CANCEL.map((phrase) => `yes ${phrase}`)]),
  raise: new Set([...YES, ...RAISE, ...RAISE.map((phrase) => `yes ${phrase}`)]),
};

/** The whole message must be a yes. "Yes, but make it two" asks for a change. */
export function isYes(message: string, action: Pending["action"]): boolean {
  if (message.includes("?")) return false;
  const words = message.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return PHRASES[action].has(words);
}
