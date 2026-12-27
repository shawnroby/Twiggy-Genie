# Architecture

Twiggy is one Node.js process and one Postgres database. The process holds the Commerce API, the MCP server, the sign-in for assistants, Genie and Genie's web page.

One idea shapes everything: **a rule that must hold is checked in code, as close to the database as possible.** A language model can help the user choose, but it can't add a dish the user is allergic to, and Genie's model can't place an order.

## Diagram

```mermaid
flowchart TB
  browser["Browser<br/>Genie web app (React)"]
  assistant["Claude, Cursor or another<br/>MCP assistant"]
  gemini["Google Gemini"]

  subgraph server["Twiggy: one Node.js process (Express)"]
    session["Web sign-in<br/>src/web"]
    oauth["OAuth 2.1 sign-in<br/>src/oauth"]
    genie["Genie agent and guardrails<br/>src/genie"]
    mcp["MCP server, 8 tools<br/>/mcp, src/mcp"]
    rest["REST API<br/>/api"]
    core["Commerce rules<br/>src/catalogue, src/carts, src/orders"]
    simulator["Order simulator<br/>src/orders/simulator.ts"]
  end

  db[("Postgres on Neon")]

  browser -->|"cookie"| session
  browser -->|"messages, streamed replies"| genie
  browser -->|"cart, orders"| rest
  assistant -->|"signs in once"| oauth
  assistant -->|"bearer token"| mcp
  genie -->|"which tool next?"| gemini
  genie -->|"same tools, user's token"| mcp
  mcp --> core
  rest --> core
  simulator --> core
  core --> db
  session --> db
  oauth --> db
  genie -->|"saved chats"| db
```

Genie calls `/mcp` over HTTP like any other assistant. It has no private way to order, so whatever the tools refuse to Claude they also refuse to Genie.

## How an order is placed in Genie

```mermaid
sequenceDiagram
  actor User
  participant Genie as Genie (code)
  participant Model as Gemini
  participant MCP as MCP tools

  User->>Genie: Something spicy under ₹300
  Genie->>Genie: Read and save the limits (₹300)
  Genie->>Model: Chat, tools (without place_order)
  Model-->>Genie: search_restaurants
  Genie->>MCP: search_restaurants, with the limits added
  MCP-->>Model: Dishes that suit the user
  Model-->>Genie: add_to_cart, preview_order
  Genie->>MCP: add_to_cart, preview_order
  MCP-->>Genie: Total and confirmation_id
  Genie->>User: Preview, written by code. Shall I place it?
  User->>Genie: yes
  Genie->>MCP: place_order with the confirmation_id
  MCP->>MCP: Check every rule again
  MCP-->>User: Order placed
```

The model takes no part after the preview. Code writes the preview, reads the yes, and places the order. Above ₹2,000 it asks a second time.

## Where each rule is enforced

| Rule | In Genie | In the API and MCP tools | In the database |
| --- | --- | --- | --- |
| No allergen from the profile | | Search, cart, preview and placement | |
| Never break the profile's diet | | Search, cart, preview and placement | |
| Diet, allergy, price or time stated in a chat | Read by code, saved with the chat, added to tool calls | Checked on preview, and again on placement | |
| No order without a valid confirmation | The model has no `place_order` | `place_order` needs an unexpired `confirmation_id` | |
| One confirmation makes one order | | A retry returns the same order | `UNIQUE` on `orders.preview_id` |
| Second yes above ₹2,000 | Asks again | Refused without `confirm_large_order` | |
| One restaurant per order | | Refused with a reason | Two foreign keys on `cart_items` |
| Instructions hidden in restaurant data | Names cut to one short line | Descriptions are never returned | A comment marks the column as untrusted |

An assistant such as Claude does receive `place_order`. The server can require a fresh preview, but it can't see whether the user said yes there. That part relies on the assistant and on its own approval prompt.

## Data model

```mermaid
erDiagram
  cities ||--o{ restaurants : has
  restaurants ||--o{ dishes : serves
  cities ||--o{ users : "lives in"
  users ||--o| carts : owns
  carts ||--o{ cart_items : holds
  dishes ||--o{ cart_items : "added as"
  carts ||--o{ order_previews : "previewed as"
  order_previews ||--o| orders : "confirmed as"
  orders ||--|{ order_items : contains
  orders ||--|{ order_events : "goes through"
  users ||--o{ api_tokens : "signs in with"
  users ||--o{ oauth_grants : "allows an app"
  oauth_grants ||--o{ oauth_codes : issues
  oauth_grants ||--o{ oauth_refresh_tokens : issues
  oauth_grants ||--o{ api_tokens : issues
  users ||--o{ genie_conversations : has
  genie_conversations ||--o{ genie_items : records
```

`oauth_clients` stands alone, because an app can also be identified by a web address and then has no row.

| Tables | What to know |
| --- | --- |
| `cities`, `restaurants`, `dishes` | The dataset: 6 cities, 120 restaurants, 3,000 dishes, with their original ids. `allergens` is empty for "none listed" and null for "unknown", which counts as unsafe for anyone with an allergy |
| `users` | Login and profile: diet, allergens, city, address and an optional default budget. Test users have no email or password |
| `api_tokens`, `oauth_*` | Only SHA-256 hashes of tokens and codes are stored. A token with a `grant_id` belongs to an app and works on `/mcp` only |
| `carts`, `cart_items` | One cart per user. `version` goes up on every change, so an old preview can be recognised |
| `order_previews` | Exactly what the user was shown: dishes, prices, limits, address and delivery time. Its id is the `confirmation_id`, valid for 10 minutes |
| `orders`, `order_items`, `order_events` | Names and prices are copied, so later menu changes don't alter old orders. The status timetable is fixed when the order is placed |
| `genie_conversations`, `genie_items` | Every message and tool call, in order. The conversation also keeps the limits stated in the chat and what the next "yes" would do |

- Money is stored in whole paise, never as a decimal fraction.
- Tables are defined by the SQL files in `db/migrations`. `src/db/schema.ts` is only a typed view of them for queries.

## Trade-offs

| Choice | Why | What it costs |
| --- | --- | --- |
| One process for the API, MCP server, Genie and web page | One thing to deploy, one login, no calls between services to secure | The parts can't be scaled or released separately |
| Genie calls `/mcp` over HTTP, not the functions directly | Proves that the tools are enough for any assistant, and gives Genie no shortcut around the rules | A little extra time per tool call |
| Our own agent loop, not a framework such as LangGraph | Each tool call passes through one place where the limits are applied, and a yes is handled without the model | We maintain the loop, retries and streaming ourselves |
| Limits are read from the user's words by patterns, not by the model | The same words always give the same limit, and the model can't drop one | It mainly understands English. Unusual wording can be missed, and then only the profile, the budget and the model's own reading apply |
| Matching allergies too widely | A wrong match only hides some dishes. A missed one could hurt someone | Some suitable dishes may be left out. Starting a new chat clears it |
| Preview first, then place, with every rule checked twice | A price, address or profile that changed in between can't slip through | One more step, and some previews have to be repeated |
| Our own OAuth server | Assistants connect with the normal Twiggy login, with no other service to set up | Security code that we must maintain |
| Order steps are worked out from times stored with the order | Tracking stays right after a restart or while the free server sleeps | Real kitchens don't follow a timetable |
| Gemini's free tier | Costs nothing while testing | Few requests a day, sometimes busy, and Google may use what is sent. Genie doesn't send the saved email or address, but what the user types is sent. `src/genie/model.ts` keeps the provider replaceable |
| Addresses are not looked up on a map | No map service or key needed | Delivery time is measured from the city centre unless the profile has `lat` and `lng` |
| Starters and desserts are listed by name | The dataset doesn't say which dishes are starters | A new starter must be added to `src/genie/portions.ts` |
| Rate limits are counted in memory | No extra service | They start again with the server, and would not be shared between several servers. Genie's daily limits are counted in the database |
| Render's free plan | Costs nothing | The server sleeps after 15 minutes, and the next visit takes about a minute |

## The code

| Path | Holds |
| --- | --- |
| `src/accounts` | Sign-up, login, tokens and profiles |
| `src/catalogue` | Search and menus. `rules.ts` holds the diet and allergen rules |
| `src/carts` | Carts. `quote.ts` prices a cart and checks it against every rule |
| `src/orders` | Preview, placement and tracking. `lifecycle.ts` holds the status rules, `simulator.ts` the timer |
| `src/mcp` | The MCP endpoint, its eight tools and their result types |
| `src/oauth` | Sign-in for MCP apps. `clients.ts` checks the app, `grants.ts` handles codes and tokens, `page.ts` is the page |
| `src/genie` | The agent. `agent.ts` is the loop, `limits.ts` reads limits, `portions.ts` checks the amount of food, `confirm.ts` decides what counts as a yes, `gemini.ts` is the model |
| `src/web`, `web` | The web page's sign-in, and the page itself |
| `src/geo.ts` | Distance and travel time |
| `src/db` | Database connection and typed tables |
| `src/app.ts`, `src/server.ts` | The app, and the process that runs it |
| `db`, `scripts` | Table definitions, the dataset, and the commands that load them |
| `test` | Tests, run against a real Postgres |
