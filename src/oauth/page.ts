// The page a user sees when an app such as Claude asks to use their Twiggy account.
import { createHash } from "node:crypto";
import { CITIES } from "../accounts/profile.ts";
import { ALLERGENS } from "../db/schema.ts";
import { isLoopback } from "../loopback.ts";
import type { OAuthClient } from "./clients.ts";

const STYLE = `
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:light-dark(#f4f6f1,#141813);color:light-dark(#1c2419,#e8ede5);font:16px/1.5 system-ui,sans-serif}
main{width:100%;max-width:420px;padding:32px;border-radius:12px;background:light-dark(#fff,#1f251d)}
.brand{margin:0 0 24px;font-weight:700;color:light-dark(#2c6e2f,#8fd08f)}
h1{margin:0 0 12px;font-size:24px;line-height:1.25;overflow-wrap:anywhere}
p,ul{margin:0 0 16px}
ul{padding-left:20px}
.note{padding:12px;border-radius:8px;background:light-dark(#f4f6f1,#2a3227);font-size:14px;overflow-wrap:anywhere}
.error{color:light-dark(#b3261e,#ffb4ab);font-weight:600}
label{display:block;margin:0 0 16px;font-weight:600}
fieldset{margin:0 0 16px;padding:0;border:0}
legend{padding:0;margin-bottom:4px;font-weight:600}
.hint{margin:0 0 4px;font-size:14px}
label.check{display:flex;align-items:center;gap:10px;min-height:36px;margin:0;font-weight:400}
input[type=checkbox]{width:20px;height:20px;margin:0;flex:none;accent-color:light-dark(#2c6e2f,#8fd08f)}
input:not([type=checkbox]),select{display:block;width:100%;margin-top:4px;padding:10px 12px;border:1px solid light-dark(#858f80,#7c8777);border-radius:8px;background:light-dark(#fff,#1f251d);color:inherit;font:inherit}
button{width:100%;min-height:44px;padding:10px;border:0;border-radius:8px;background:light-dark(#2c6e2f,#8fd08f);color:light-dark(#fff,#10240f);font:inherit;font-weight:600;cursor:pointer}
button.quiet{margin-top:8px;background:transparent;color:inherit}
:focus-visible{outline:3px solid light-dark(#7fb77f,#cfeacf);outline-offset:2px}
`;

/** No scripts, no outside content, and no other site may show this page in a frame. */
export const PAGE_HEADERS = {
  // `form-action` is left out: browsers also apply it to the redirect back to the app, and would block it.
  "Content-Security-Policy": `default-src 'none'; style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'; base-uri 'none'; frame-ancestors 'none'`,
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (text: string) => text.replace(/[&<>"']/g, (character) => ENTITIES[character]!);

const page = (title: string, content: string) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<p class="brand">Twiggy</p>
${content}
</main>
</body>
</html>`;

/** Says who is asking. An app can call itself anything, so only its addresses count. */
function origin(client: OAuthClient, redirectUri: string): string {
  const target = new URL(redirectUri);
  const app = client.website
    ? `This app is described by <strong>${escape(client.website)}</strong>.`
    : "This app chose its own name, and Twiggy has not checked it.";
  if (isLoopback(target)) {
    return `${app} You will return to an app on <strong>this computer</strong>. Continue only if you just started connecting from there.`;
  }
  const place = target.protocol === "https:" ? target.host : `the ${target.protocol.slice(0, -1)} app`;
  return `${app} You will return to <strong>${escape(place)}</strong>. Continue only if you trust it.`;
}

type FormOptions = {
  client: OAuthClient;
  redirectUri: string;
  /** Sent back unchanged with the form. */
  fields: Record<string, string | undefined>;
  error?: string;
};

/** Both forms say what the app gets, because both of them allow it. */
function form({ client, redirectUri, fields, error }: FormOptions, heading: string, content: string): string {
  const hidden = Object.entries(fields)
    .filter((field): field is [string, string] => field[1] !== undefined)
    .map(([name, value]) => `<input type="hidden" name="${escape(name)}" value="${escape(value)}">`)
    .join("\n");
  return page(
    "Connect to Twiggy",
    `<h1>${escape(heading)}</h1>
<p>${escape(client.name)} will be able to:</p>
<ul>
<li>search using your diet, allergies, budget and location</li>
<li>see and change your cart</li>
<li>place, track and cancel orders</li>
</ul>
<p class="note">${origin(client, redirectUri)}</p>
${error ? `<p class="error" role="alert">${escape(error)}</p>` : ""}
<form method="post" action="/oauth/authorize">
${hidden}
${content}
<button class="quiet" name="decision" value="cancel" formnovalidate>Cancel</button>
</form>`,
  );
}

const emailField = (email: string) =>
  `<label>Email<input type="email" name="email" value="${escape(email)}" autocomplete="username" required></label>`;

export const signInPage = ({ email = "", ...options }: FormOptions & { email?: string }) =>
  form(options, `Connect ${options.client.name} to your Twiggy account`, `${emailField(email)}
<label>Password<input type="password" name="password" autocomplete="current-password" required></label>
<button name="decision" value="allow">Sign in and allow</button>
<button class="quiet" name="decision" value="show_signup" formnovalidate>Create an account</button>`);

/** What was typed, shown again after a mistake. The password never is. */
export type SignUpValues = {
  email: string; diet: string; allergens: string[]; noAllergies: boolean; city: string; address: string; budget: string;
};

const DIET_NAMES = { veg: "Vegetarian", eggetarian: "Vegetarian with eggs", nonveg: "Non-vegetarian", jain: "Jain" };
const ALLERGEN_NAMES: Record<(typeof ALLERGENS)[number], string> = {
  dairy: "Dairy", egg: "Egg", gluten: "Gluten", peanut: "Peanut", shellfish: "Shellfish", soy: "Soy", tree_nut: "Tree nuts",
};

function choice(label: string, name: string, options: [value: string, text: string][], chosen: string): string {
  const list = options.map(([value, text]) => `<option value="${value}"${value === chosen ? " selected" : ""}>${text}</option>`);
  return `<label>${label}<select name="${name}" required><option value="">Choose one</option>${list.join("")}</select></label>`;
}

const check = (name: string, value: string, text: string, checked: boolean) =>
  `<label class="check"><input type="checkbox" name="${name}" value="${value}"${checked ? " checked" : ""}>${text}</label>`;

export const signUpPage = ({ values, ...options }: FormOptions & { values: SignUpValues }) =>
  form(options, `Create a Twiggy account and connect ${options.client.name}`, `${emailField(values.email)}
<label>Password, at least 8 characters<input type="password" name="password" autocomplete="new-password" minlength="8" maxlength="200" required></label>
${choice("Diet", "diet", Object.entries(DIET_NAMES), values.diet)}
<fieldset><legend>Allergies</legend>
<p class="hint">Dishes listing these are never ordered for you. Twiggy can't check other allergies.</p>
${ALLERGENS.map((name) => check("allergens", name, ALLERGEN_NAMES[name], values.allergens.includes(name))).join("\n")}
${check("no_allergies", "yes", "None of these", values.noAllergies)}
</fieldset>
${choice("City", "city", CITIES.map((city) => [city, city]), values.city)}
<label>Delivery address<input type="text" name="address" value="${escape(values.address)}" autocomplete="street-address" maxlength="300" required></label>
<label>Usual budget for an order in ₹, optional<input type="number" name="budget" value="${escape(values.budget)}" min="1" max="1000000" step="0.01"></label>
<button name="decision" value="create">Create account and allow</button>
<button class="quiet" name="decision" value="show_signin" formnovalidate>I already have an account</button>`);

export const problemPage = (message: string) =>
  page("Can't connect to Twiggy", `<h1>Can't connect to Twiggy</h1>\n<p>${escape(message)}</p>\n<p>Go back to the app and try again.</p>`);
