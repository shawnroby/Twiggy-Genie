// How many people the food is for, and whether the cart has enough of it.
// The dataset does not say which dishes are starters, so the names are listed here. Anything else counts as a main course.
export const STARTERS = [
  "Chilli Paneer", "Veg Manchurian", "Fish Fry", "Medu Vada", "Bhel Puri", "Pani Puri", "Dabeli", "Vada Pav", "Sprouts Chaat",
];
export const DESSERTS = ["Chocolate Brownie", "Fruit Custard", "Gulab Jamun", "Peanut Chikki", "Rasmalai"];
const NOT_MAIN = [...STARTERS, ...DESSERTS].map((name) => name.toLowerCase());

const WORDS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const COUNT = `(\\d{1,2}|${WORDS.join("|")})`;
const PERSON = "(?:people|persons?|ppl|pax|adults?|guests?|friends|members|of us)";
/** "For two" is about people unless a thing follows, as in "for two dosas" or "for 30 minutes". */
const AFTER = `(?=\\s*(?:$|[.,!?;:)]|(?:under|below|within|in|at|by|from|with|without|and|but|please|tonight|today|now|max|no|that|which|less|up to|around|near|to)\\b|₹|rs\\b))`;
const PATTERNS = [
  `\\b${COUNT}\\s+${PERSON}\\b`, `\\bfamily of ${COUNT}\\b`, `\\b(?:we are|we're) ${COUNT}${AFTER}`, `\\bfor ${COUNT}${AFTER}`,
].map((source) => new RegExp(source, "g"));

/** Reads "dinner for two" or "there are 4 of us". Undefined if the message does not say. */
export function readPeople(message: string): number | undefined {
  const text = message.toLowerCase().replace(/[’‘`]/g, "'").replace(/\s+/g, " ");
  for (const pattern of PATTERNS) {
    const said = [...text.matchAll(pattern)].at(-1)?.[1];
    const count = said ? WORDS.indexOf(said) + 1 || Number(said) : 0;
    if (count >= 1 && count <= 20) return count;
  }
  if (/\b(?:just|only) (?:for )?(?:me|myself)\b/.test(text)) return 1;
  if (/\b(?:me and my|my) (?:wife|husband|partner|girlfriend|boyfriend|friend) and (?:me|i)\b|\bme and my (?:wife|husband|partner|girlfriend|boyfriend|friend|mom|dad|mother|father|brother|sister)\b/.test(text)) return 2;
  return undefined;
}

/** What is short, in words for the user. Undefined if there is enough for everyone. */
export function tooLittle(items: { name: string; quantity: number }[], people: number): string | undefined {
  const count = (lines: typeof items) => lines.reduce((sum, line) => sum + line.quantity, 0);
  const mains = items.filter((line) => !NOT_MAIN.includes(line.name.replace(/\s*\(.*\)$/, "").trim().toLowerCase()));
  const all = count(items);
  const have = mains.length > 0 ? count(mains) : all;
  if (all === 0 || have >= people) return undefined;
  const thing = mains.length > 0 ? "main course" : "dish";
  return `The cart has ${have} ${have === 1 ? thing : thing === "dish" ? "dishes" : "main courses"} for ${people} people.`;
}
