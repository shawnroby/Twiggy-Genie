// The page a user sees when an app such as Claude asks to use their Twiggy account.
import { createHash } from "node:crypto";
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
input{display:block;width:100%;margin-top:4px;padding:10px 12px;border:1px solid light-dark(#858f80,#7c8777);border-radius:8px;background:transparent;color:inherit;font:inherit}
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

export function signInPage(options: {
  client: OAuthClient;
  redirectUri: string;
  /** Sent back unchanged with the form. */
  fields: Record<string, string | undefined>;
  email?: string;
  error?: string;
}): string {
  const { client, redirectUri, fields, email = "", error } = options;
  const hidden = Object.entries(fields)
    .filter((field): field is [string, string] => field[1] !== undefined)
    .map(([name, value]) => `<input type="hidden" name="${escape(name)}" value="${escape(value)}">`)
    .join("\n");
  return page(
    "Connect to Twiggy",
    `<h1>Connect ${escape(client.name)} to your Twiggy account</h1>
<p>It will be able to:</p>
<ul>
<li>search using your diet, allergies, budget and location</li>
<li>see and change your cart</li>
<li>place, track and cancel orders</li>
</ul>
<p class="note">${origin(client, redirectUri)}</p>
${error ? `<p class="error" role="alert">${escape(error)}</p>` : ""}
<form method="post" action="/oauth/authorize">
${hidden}
<label>Email<input type="email" name="email" value="${escape(email)}" autocomplete="username" required></label>
<label>Password<input type="password" name="password" autocomplete="current-password" required></label>
<button name="decision" value="allow">Sign in and allow</button>
<button class="quiet" name="decision" value="cancel" formnovalidate>Cancel</button>
</form>`,
  );
}

export const problemPage = (message: string) =>
  page("Can't connect to Twiggy", `<h1>Can't connect to Twiggy</h1>\n<p>${escape(message)}</p>\n<p>Go back to the app and try again.</p>`);
