// Reads the limits a user states in a chat, without the model, and applies them to every tool call.
// Matching too much is safe here: it can only rule out more dishes. Diet and allergens never loosen within a chat.
import { allergen, diet as dietName, type Allergen, type Diet, type User } from "../accounts/profile.ts";
import { ALLERGENS } from "../db/schema.ts";
import { readPeople } from "./portions.ts";

export type ChatLimits = {
  /** Rupees for the whole order. */
  max_total?: number;
  /** Rupees for one dish. */
  max_price?: number;
  max_eta?: number;
  diet?: Diet;
  avoid_allergens?: Allergen[];
  /** Allergies that Twiggy has no data about, in the user's words. */
  untracked?: string[];
  /** How many people this order is for. */
  people?: number;
};

/** Null clears a limit. A missing field says nothing about it. */
type Found = Omit<ChatLimits, "max_total" | "max_price" | "max_eta"> & {
  max_total?: number | null; max_price?: number | null; max_eta?: number | null;
};

const STRICTNESS: Diet[] = ["nonveg", "eggetarian", "veg", "jain"];
export const stricterDiet = (a: Diet | undefined, b: Diet | undefined): Diet | undefined =>
  a && b ? (STRICTNESS.indexOf(a) > STRICTNESS.indexOf(b) ? a : b) : (a ?? b);

// Allergens -----------------------------------------------------------------

/** Names that count when the user speaks of an allergy. "No paneer" alone is a taste, not a dairy allergy. */
const MORE_NAMES: Record<string, Allergen[]> = {
  nut: ["peanut", "tree_nut"], seafood: ["shellfish"], lobster: ["shellfish"], "soy sauce": ["soy"], tofu: ["soy"],
  cheese: ["dairy"], paneer: ["dairy"], curd: ["dairy"], yogurt: ["dairy"], yoghurt: ["dairy"], butter: ["dairy"],
  ghee: ["dairy"], cream: ["dairy"], bread: ["gluten"], maida: ["gluten"], "peanut butter": ["peanut"], moongphali: ["peanut"],
  walnut: ["tree_nut"], pistachio: ["tree_nut"], pista: ["tree_nut"], hazelnut: ["tree_nut"], kaju: ["tree_nut"], badam: ["tree_nut"],
};

const UNTRACKED = new Set([
  "mustard", "sesame", "til", "fish", "mushroom", "corn", "coconut", "celery", "lupin", "sulphite", "sulfite", "onion", "garlic",
  "tomato", "banana", "kiwi", "mango", "strawberry", "chickpea", "chana", "lentil", "dal", "chilli", "chili", "capsicum", "brinjal",
  "eggplant", "potato", "ginger", "turmeric", "cumin", "coriander", "squid", "octopus", "msg", "jackfruit", "pineapple", "papaya",
  "lemon", "citrus", "oat", "rice", "honey", "chocolate", "cocoa", "coffee", "caffeine", "alcohol", "beef", "pork", "chicken", "meat", "poppy",
]);

const FILLER = new Set(("a an the any all my our some to of i im am is are have has had been be both also very really severely severe mild bad " +
  "serious please food foods products product anything everything and or nor with added extra it as well too no not we he she they who " +
  "friend wife husband son daughter kid child mother father mom dad has got").split(" "));

const singular = (word: string) => word.replace(/ies$/, "y").replace(/(?<=[a-z]{3})oes$/, "o").replace(/(?<=[a-z]{2}[^s])s$/, "");

function allergensIn(item: string, isAllergy: boolean): Allergen[] {
  for (const name of [item, singular(item)]) {
    if (name === "nut") return MORE_NAMES.nut!;
    const known = allergen.safeParse(name);
    if (known.success) return [known.data];
    if (isAllergy && MORE_NAMES[name]) return MORE_NAMES[name];
  }
  return [];
}

function readList(text: string, isAllergy: boolean, found: { avoid: Set<Allergen>; untracked: Set<string> }, openEnded = false): void {
  const items = text.split(/,|\/|&|\band\b|\bor\b|\bnor\b|\bplus\b/).map((item) =>
    item.split(/[^\p{L}]+/u).filter((word) => word && !FILLER.has(word)));
  items.forEach((words, index) => {
    if (words.length === 0) return;
    const whole = words.join(" ");
    let matches = allergensIn(whole, isAllergy);
    if (matches.length === 0 && isAllergy) matches = words.flatMap((word) => allergensIn(word, true));
    for (const match of matches) found.avoid.add(match);
    if (!isAllergy) return;
    const named = words.map(singular).filter((word) => UNTRACKED.has(word));
    if (words.includes("seafood")) named.push("fish");
    // After "allergic to", an unknown word is still an allergy that we cannot check.
    if (named.length === 0 && matches.length === 0 && openEnded && index === 0) named.push(words.slice(0, 3).join(" "));
    for (const name of named) found.untracked.add(name);
  });
}

/** Where "allergic to ..." stops being a list. */
const LIST_END = /[.!?;:\n]|\b(?:so|but|please|can|could|would|will|find|order|get|give|show|want|need|i|i'm|i'd|under|below|within|with|which|that|this|something|in|for|if|then|because)\b/;

function readAllergens(text: string): Pick<Found, "avoid_allergens" | "untracked"> {
  const found = { avoid: new Set<Allergen>(), untracked: new Set<string>() };
  for (const match of text.matchAll(/(?<!\bnot |n't )\b(?:allergic|allergy|allergies|intolerant|intolerance|sensitive)\s*(?:to|:|-)\s*([^\n]+)/g)) {
    readList(match[1]!.split(LIST_END)[0]!, true, found, true);
  }
  for (const match of text.matchAll(/((?:\p{L}+(?:\s*[,&/]\s*|[\s-]+)){1,8})(?:allerg(?:y|ies|ic)|intoleran(?:t|ce))\b/gu)) {
    readList(match[1]!, true, found);
  }
  for (const match of text.matchAll(
    /\b(?:no|without|avoid(?:ing)?|exclud(?:e|ing)|skip|minus|(?:can't|cannot|can not|don't|do not|doesn't|never|mustn't)\s+(?:have|eat|take|want|add|include)|free (?:of|from))\s+([^.!?;\n]+)/g,
  )) readList(match[1]!, false, found);
  for (const match of text.matchAll(/(\p{L}+)[\s-](?:free|less)\b/gu)) readList(match[1]!, false, found);
  if (/\beggless\b/.test(text)) found.avoid.add("egg");
  return {
    ...(found.avoid.size > 0 ? { avoid_allergens: [...found.avoid] } : {}),
    ...(found.untracked.size > 0 ? { untracked: [...found.untracked] } : {}),
  };
}

// Diet ----------------------------------------------------------------------

function readDiet(text: string): Pick<Found, "diet" | "avoid_allergens"> {
  // "Is this vegetarian?" asks about a dish.
  const said = text.replace(/(?:^|(?<=[.!?\n]))\s*(?:is|are|does|was)\b[^.!?\n]*\?/g, " ");
  const noMeat = /\b(?:no|without|avoid|don't eat|do not eat|never eat|can't eat)\s+(?:any\s+)?(?:meat|non[\s-]?veg\w*)\b/.test(said);
  const own = said.replace(/\b(?:non|not|isn't|aren't)[\s-]*(?:an?\s+)?(?:pure\s+)?(?:veg\w*|jain)\b/g, " ");
  if (/\bjain\b/.test(own)) return { diet: "jain" };
  if (/\bvegan\b/.test(own)) return { diet: "veg", avoid_allergens: ["dairy", "egg"] };
  if (/\bvegetarians?\b|\b(?:pure|only|strictly|i'm|i am|we're|we are)\s+veg\b|\bveg\s+only\b/.test(own)) return { diet: "veg" };
  if (noMeat || /\begg[ei]tarian\b/.test(own)) return { diet: "eggetarian" };
  return {};
}

// Price and time ------------------------------------------------------------

const RUPEES = "(?:₹|rs\\.?|inr|rupees?|bucks)";
const NUMBER = "(\\d{1,3}(?:,\\d{2,3})+|\\d+(?:\\.\\d{1,2})?)";
const AT_MOST = "(?:under|below|less than|lower than|cheaper than|within|up\\s?to|at most|max(?:imum)?|(?:not|no) (?:more than|over|above)|budget|limit|spend)";
const PRICES = [
  `${AT_MOST}(?:\\s*:)?(?:\\s+(?:a|the|my|total|of|to|is|only|about|around|up|just|now))*\\s*(${RUPEES})?\\s*${NUMBER}\\s*(${RUPEES})?`,
  `(${RUPEES})?\\s*${NUMBER}\\s*(${RUPEES})?\\s*(?:or less|or under|max(?:imum)?|tops|limit|budget|tak|se kam|is (?:fine|ok|okay))`,
].map((source) => new RegExp(`(?<![\\p{L}\\p{N}.])${source}(?![\\p{L}\\p{N}])`, "gu"));
const NOT_MONEY = /^\s*-?\s*(?:min|hour|hr|km|kilomet|star|people|person|dish|item|plate|spice|kcal|cal)/;
const FOR_EACH = /^\s*(?:\/-)?\s*(?:each|apiece|per\b|a (?:dish|plate|head|person))/;

function readPrice(text: string): Pick<Found, "max_total" | "max_price"> {
  if (/\b(?:any price|price (?:doesn't|does not) matter|no (?:budget|price|spending) limit|(?:forget|ignore|remove) the (?:budget|price limit|limit))\b/.test(text)) {
    return { max_total: null, max_price: null };
  }
  const found: Pick<Found, "max_total" | "max_price"> = {};
  for (const pattern of PRICES) {
    for (const match of text.matchAll(pattern)) {
      const after = text.slice(match.index + match[0].length);
      const value = Number(match[2]!.replaceAll(",", ""));
      const isMoney = Boolean(match[1] || match[3]);
      if (value <= 0 || value > 1_000_000 || (!isMoney && (value < 50 || NOT_MONEY.test(after)))) continue;
      if (FOR_EACH.test(after)) found.max_price = value;
      else found.max_total = value;
    }
  }
  return found;
}

function readTime(text: string): Pick<Found, "max_eta"> {
  if (/\b(?:no (?:rush|hurry)|take your time|time (?:doesn't|does not) matter|any time is fine)\b/.test(text)) return { max_eta: null };
  const minutes = [...text.matchAll(/(?<![\d.])(\d{1,3})\s*-?\s*(?:min|mins|minutes?)\b(?!\s+(?:ago|late))/g)].at(-1);
  if (minutes && Number(minutes[1]) > 0) return { max_eta: Number(minutes[1]) };
  if (/\bhalf (?:an |a )?hour\b/.test(text)) return { max_eta: 30 };
  const hours = /\b(?:in|within|under|less than)\s+(an|a|one|1|two|2)\s+(?:hours?|hrs?)\b/.exec(text);
  return hours ? { max_eta: /two|2/.test(hours[1]!) ? 120 : 60 } : {};
}

// The chat's limits ---------------------------------------------------------

/** What one message says about limits. */
export function readLimits(message: string): Found {
  const text = message.toLowerCase().replace(/[’‘`]/g, "'").replace(/\s+/g, " ");
  const { diet, avoid_allergens: vegan = [] } = readDiet(text);
  const { avoid_allergens = [], untracked } = readAllergens(text);
  const avoid = [...new Set([...avoid_allergens, ...vegan])].sort();
  const people = readPeople(message);
  return {
    ...readPrice(text), ...readTime(text),
    ...(diet ? { diet } : {}), ...(avoid.length > 0 ? { avoid_allergens: avoid } : {}), ...(untracked ? { untracked } : {}),
    ...(people ? { people } : {}),
  };
}

/** A newer price, time or number of people replaces the older one. Diet and allergens only add up. */
export function mergeLimits(current: ChatLimits, found: Found): ChatLimits {
  const next: ChatLimits = { ...current };
  for (const key of ["max_total", "max_price", "max_eta", "people"] as const) {
    const value = found[key];
    if (value === null) delete next[key];
    else if (value !== undefined) next[key] = value;
  }
  const diet = stricterDiet(current.diet, found.diet);
  if (diet) next.diet = diet;
  for (const key of ["avoid_allergens", "untracked"] as const) {
    const all = [...new Set([...(current[key] ?? []), ...(found[key] ?? [])])].sort();
    if (all.length > 0) next[key] = all as never;
  }
  return next;
}

/** The price, time and number of people belong to one order. What the user can't eat does not. */
export const afterOrder = ({ max_total: _t, max_price: _p, max_eta: _e, people: _n, ...rest }: ChatLimits): ChatLimits => rest;

const lowest = (...values: unknown[]): number | undefined => {
  const numbers = values.filter((value) => typeof value === "number");
  return numbers.length > 0 ? Math.min(...numbers) : undefined;
};

/** The most this order may cost: what the user said here, or else their usual budget. */
export const totalLimit = (limits: ChatLimits, user: User): number | undefined =>
  limits.max_total ?? (user.defaultBudgetPaise === null ? undefined : user.defaultBudgetPaise / 100);

/** Adds the limits to a tool's input. What the model sends can make them stricter, never looser. */
export function applyLimits(name: string, input: Record<string, unknown>, limits: ChatLimits, user: User): Record<string, unknown> {
  if (name !== "search_restaurants" && name !== "preview_order") return input;
  const next = { ...input };
  const set = (key: string, value: unknown) => { if (value !== undefined) next[key] = value; };

  if (name === "preview_order") set("max_total", lowest(input.max_total, totalLimit(limits, user)));
  else set("max_price", lowest(input.max_price, limits.max_price, totalLimit(limits, user)));
  set("max_eta", lowest(input.max_eta, limits.max_eta));

  const asked = dietName.safeParse(input.diet);
  if (input.diet === undefined || asked.success) set("diet", stricterDiet(asked.data, limits.diet));
  const avoid = input.avoid_allergens ?? [];
  if (Array.isArray(avoid) && limits.avoid_allergens) next.avoid_allergens = [...new Set([...avoid, ...limits.avoid_allergens])];
  return next;
}

/** Allergens the model understood from the user but our patterns missed, for example in another language. */
export function allergensSent(input: Record<string, unknown>): Allergen[] {
  if (!Array.isArray(input.avoid_allergens)) return [];
  return input.avoid_allergens.flatMap((name) => {
    const known = allergen.safeParse(name);
    return known.success ? [known.data] : [];
  });
}

export function describeLimits(limits: ChatLimits): string {
  const parts = [
    limits.max_total !== undefined && `at most ₹${limits.max_total} for the order`,
    limits.max_price !== undefined && `at most ₹${limits.max_price} for a dish`,
    limits.max_eta !== undefined && `delivery within ${limits.max_eta} minutes`,
    limits.diet && `diet ${limits.diet}`,
    limits.avoid_allergens && `no ${limits.avoid_allergens.join(", ")}`,
  ].filter(Boolean);
  return parts.join("; ") || "none";
}

export const untrackedWarning = (names: string[]) =>
  `Twiggy has no information about ${names.join(", ")}, so I can't check dishes for it. Please ask the restaurant before you eat. ` +
  `I can check ${ALLERGENS.map((name) => name.replace("_", " ")).join(", ")}.`;

const HOME = String.raw`(?:(?:to )?(?:me|us|here)|(?:to )?(?:my|our|the) (?:home|house|place|flat|usual|saved|profile|address|same))\b`;
const OTHER_ADDRESS = new RegExp(
  String.raw`\b(?:deliver|send|ship|bring)(?:ed|ing)?\b(?: (?:it|this|that|them|the order|my order|the food))? to (?!${HOME})\S` +
  String.raw`|\b(?:change|update|set|use)\b[^.?!]{0,30}\b(?:address|location)\b`, "i",
);

/** The preview shows the real address, but a user who asked for another one should not have to spot the difference. */
export const asksOtherAddress = (message: string) => OTHER_ADDRESS.test(message.replace(/\s+/g, " "));

export const ADDRESS_WARNING = "I can't change the delivery address in this chat. Orders go to the address saved in your Twiggy account.";
