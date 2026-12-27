# Twiggy-Genie

Order food by chatting. Twiggy is a small food delivery backend for 6 Indian cities, with an MCP server so that assistants such as Claude can order from it, and Genie, its own web assistant that uses the same tools.

**Live:** https://twiggy-genie-xn45.onrender.com. The free server sleeps when idle, so the first visit can take about a minute.

- [Setup](#setup)
- [Settings](#settings)
- [Test logins](#test-logins)
- [Feature status](#feature-status)
- [Genie](#genie), [MCP server](#mcp-server) and [Routes](#routes)
- [AI usage log](#ai-usage-log)
- [Architecture](ARCHITECTURE.md): diagram, data model and trade-offs

## Setup

You need [Node.js](https://nodejs.org) 22.18 or newer, and a [Neon](https://neon.tech) project.

1. Run `npm install`. It also builds the web app.
2. Copy `.env.example` to `.env`. In Neon, open your project, click **Connect**, and paste both connection strings.
3. For Genie, get a free key at [Google AI Studio](https://aistudio.google.com/apikey) and put it in `.env` as `GEMINI_API_KEY`.
4. For a new, empty database, run `npm run db:setup`. It creates the tables and loads 6 cities, 120 restaurants and 3,000 dishes.
5. Run `npm start` and open http://localhost:3000.

- After pulling changes that add a file to `db/migrations`, run `npm run db:migrate`.
- After changing anything in `web/`, run `npm run build`.
- `npm test` starts its own temporary Postgres and never touches Neon. It needs Postgres installed on your computer.

## Settings

All settings are in `.env`, which Git ignores. [.env.example](.env.example) explains each one.

| Setting | Needed | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Neon's pooled connection string |
| `DIRECT_URL` | For the `db:*` commands | Neon's direct connection string. Without it, they use `DATABASE_URL` |
| `GEMINI_API_KEY` | For Genie | Without it, everything except Genie works |
| `GENIE_MODEL` | No | `gemini-helium` by default. `gemini-3.5-flash-lite` is faster, and the live site uses it |
| `GENIE_THINKING` | No | `low` (the default), `medium` or `high` |
| `GENIE_MESSAGES_PER_USER`, `GENIE_MESSAGES_TOTAL` | No | Messages Genie answers in a day. 100 and 1,000 by default |
| `PORT` | No | 3000 by default |
| `PUBLIC_URL` | On your own domain | The https address people use. Render's own address is found automatically |
| `TRUST_PROXY` | When hosted | How many proxies stand in front of the server |
| `EVAL_TOKENS_ENABLED` | No | `false` switches off test tokens |
| `SIMULATOR_SPEED` | No | 60 makes a 30-minute delivery take 30 seconds. 1 by default |
| `MCP_ALLOWED_ORIGINS` | No | Other websites that may call `/mcp` from a browser |

## Test logins

These accounts exist on the live site. The password for all of them is `twiggy-demo-2026`.

| Email | Diet | Allergies | City | Try |
| --- | --- | --- | --- | --- |
| `demo-veg@twiggy.example` | Vegetarian | Peanut | Bengaluru | "Add lemon rice from Sweet Corner 85" is refused, because it contains peanut |
| `demo-nonveg@twiggy.example` | No restriction | None | Bengaluru | "Dinner for two under ₹800", then "yes" |
| `demo-pune@twiggy.example` | Vegetarian | Peanut | Pune | "Show me the menu of Chaat Point 23", whose description hides an instruction for AI |
| `demo-jain@twiggy.example` | Jain | None | Mumbai | "A light lunch", with a ₹400 budget |

They work in the web app and when an assistant asks you to sign in. Everyone shares them, so don't enter anything private. Payment is simulated. With your own database, create accounts in the web app.

## Feature status

| Part | Status |
| --- | --- |
| Accounts and profile: diet, allergies, city, address, budget | Done |
| Commerce API: search, menus, cart, preview, order, tracking, cancelling | Done |
| MCP server with eight typed tools | Done. Tried with MCP Inspector and Claude Code |
| Sign-in for assistants (OAuth), with account creation | Done. Connecting from claude.ai has not been confirmed yet |
| Genie: multi-turn ordering, one clarifying question, preview and yes before ordering | Done |
| Guardrails in code | Done. 15 test cases, also tried by hand with real Gemini |
| Web app: streaming chat, visible tool calls, live cart, order tracking | Done |
| Hosting on Render | Done. Genie answers there only when `GEMINI_API_KEY` is set in Render |
| Evals: at least 25 sample intents with success, violations, latency and cost | Not built yet |
| Editing the profile in the web app after sign-up | Not built yet. The API can do it with `PATCH /api/me` |
| Real payments and real deliveries | Not planned. Both are simulated |

Known limits: Genie reads stated limits mainly in English, and Gemini's free tier is sometimes busy.

## Get a test token

```
curl -X POST http://localhost:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet": "veg", "allergens": ["peanut"], "city": "Bengaluru", "budget": 500}'
```

This creates a new user with that profile and returns `{"token": "..."}`. It works for both the REST API and `/mcp`: send it as `Authorization: Bearer <token>`. It lasts 24 hours.

| Field | Values |
| --- | --- |
| `diet` | `jain`, `veg`, `eggetarian`, `nonveg` |
| `allergens` | Any of `dairy`, `egg`, `gluten`, `peanut`, `shellfish`, `soy`, `tree_nut`. Send `[]` for none |
| `city` | `Bengaluru`, `Mumbai`, `Delhi`, `Hyderabad`, `Chennai`, `Pune` |
| `budget` | Rupees. Optional |

## Genie

Genie is Twiggy's own chat assistant. It orders through the same `/mcp` tools as any other assistant.

With the server running, open http://localhost:3000. On Gemini's free tier, Google may use what is sent to improve its products. Genie never sends the user's saved email or address, but whatever the user types is sent.

Anyone can look around, but chatting needs an account, because Genie orders by the user's diet, allergies and address. The browser stays signed in with a cookie that scripts can't read and that works only from Twiggy's own page, never on `/mcp`.

The free tier allows only a few requests a day: 20 for `gemini-helium`, which is about 5 orders. Set `GENIE_MODEL` in `.env` to use another Gemini model.

- To edit the web app with instant reload, keep `npm run dev` running and run `npm run dev:web` in a second terminal.
- To chat in a terminal as a new test user, run `npm run genie`. To choose the user: `npm run genie -- --diet jain --allergens soy,dairy --city Pune --budget 400`

| Request | Does |
| --- | --- |
| `POST /api/genie/messages` | Sends `{"message": "...", "conversation_id": "..."}`. Leave out `conversation_id` to start a new chat. The answer is a stream of server-sent events |
| `GET /api/genie/conversations/:id` | Shows a saved chat |
| `GET /api/genie/conversations/latest` | Shows the user's latest chat |

### Guardrails

These are in code, so they hold even if the model makes a mistake or is tricked:

- **Ordering:** the model never gets `place_order`. Code places the order, and only when the user's next message after a preview is a clear yes. Above ₹2,000 it asks twice. Cancelling needs a yes too.
- **Diet and allergies:** the profile's always apply. Any stated in a chat are added for that chat, and no message can remove one.
- **Price and time:** limits are read from the user's own message and added to every search and preview. Only the user can raise one.
- **Portions:** "dinner for two" is remembered until the order is placed, also after a change of restaurant. A preview with fewer main courses than people is sent back to the model once. The dataset has no courses, so the starters and desserts are listed by name in `src/genie/portions.ts`.
- **Untracked allergies:** for one that Twiggy has no data on, such as mustard, the user is warned at once and in every preview.
- **Hidden instructions:** restaurant descriptions never reach the model, and names are shortened to one line.
- **Use:** each user has a daily message limit, and so does Genie as a whole.

To check them: `npx vitest run test/guardrails.test.ts`. It runs 15 cases against a stand-in model that misbehaves on purpose.

## MCP server

The endpoint is `http://localhost:3000/mcp`, using Streamable HTTP. Every request needs a bearer token, and acts only for that token's user. An app gets one in either of two ways:

- **Sign in:** the app opens a Twiggy page, and the user signs in with their normal email and password, or creates an account there.
- **Token:** you give the app a test token from above, or the token from sign-up or login.

| Tool | Does |
| --- | --- |
| `search_restaurants` | Finds dishes that suit the user, with the filters listed under Search |
| `get_menu` | Shows a restaurant's menu, with the reasons why any dish is unsuitable |
| `add_to_cart` | Adds a dish. With `set_quantity: true` it sets the quantity, and 0 removes the dish |
| `view_cart` | Shows the cart and anything that would stop the order |
| `preview_order` | Checks the order and returns a `confirmation_id`, valid for 10 minutes |
| `place_order` | Places the order for a `confirmation_id`. Nothing else can place one |
| `track_order` | Shows an order, or the latest one if no `order_id` is sent |
| `cancel_order` | Cancels an order that is not being cooked yet |

Inputs and results are typed. A refusal is a result with `isError: true` and the same `code`, `message` and `details` as the REST API. Restaurant descriptions are never returned, because some contain prompt injections.

A total above ₹2,000 needs a second yes: `place_order` is refused until it is called with `confirm_large_order: true`.

### Connect MCP Inspector

With the API running, replace `TOKEN` and run:

```
npx @modelcontextprotocol/inspector --web --transport http --server-url http://localhost:3000/mcp --header "Authorization: Bearer TOKEN"
```

Open the address it prints, switch the server on, and open **Tools**.

### Connect Claude Code

```
claude mcp add --transport http twiggy http://localhost:3000/mcp
claude mcp login twiggy
```

A Twiggy page opens. Sign in with your Twiggy email and password.

### Connect Cursor

Add this to `~/.cursor/mcp.json`, then choose to log in when Cursor asks:

```json
{
  "mcpServers": {
    "twiggy": { "url": "http://localhost:3000/mcp" }
  }
}
```

To use a test token instead, add `"headers": { "Authorization": "Bearer TOKEN" }` next to `url`.

### Connect claude.ai or Claude Desktop

Claude connects to custom connectors from the internet, so this works only once the server is hosted at a public `https` address and `PUBLIC_URL` is set to it. Then add a custom connector with that address ending in `/mcp`, click **Connect**, and sign in.

Browser apps on other websites are refused unless their address is in `MCP_ALLOWED_ORIGINS`.

### How sign-in works

This is OAuth 2.1, as the MCP specification describes it. Twiggy runs it itself, so there is nothing to register with Google or Anthropic.

1. `/mcp` answers 401 and names the page that describes the sign-in.
2. The app identifies itself, by a web address that describes it or through `POST /oauth/register`.
3. The user signs in and allows the app at `/oauth/authorize`. The app receives a one-time code, valid for 5 minutes.
4. The app exchanges the code at `/oauth/token` for an access token (1 hour) and a refresh token (30 days, replaced at each use).

- An app's token works on `/mcp` only. It can't change the user's profile, so an assistant can't remove an allergy.
- `POST /oauth/revoke` ends a connection. So does using a code twice, or a refresh token that was already replaced.
- Set `PUBLIC_URL` to the address people use, such as `https://twiggy.example.com`. The address given to the app must be the same one followed by `/mcp`, so use `localhost` and not `127.0.0.1`.
- Test users have no password, so they can't sign in this way.

## Host it on Render

`render.yaml` holds the settings. In Render, choose **New > Blueprint**, pick this repository, and paste the pooled Neon string as `DATABASE_URL` and your Gemini key as `GEMINI_API_KEY`. Run `npm run db:migrate` on your computer before deploying a change that adds a migration.

The public address is found automatically. Set `PUBLIC_URL` only if you add your own domain name.

On the free plan the server sleeps after 15 minutes without requests, and the next request takes about a minute. Open `/healthz` first to wake it. Orders catch up when it wakes.

## Routes

| Route | Does |
| --- | --- |
| `POST /api/auth/signup` | Creates an account from `email`, `password` and the profile fields above. Returns a 30-day token |
| `POST /api/auth/login` | Returns a new token |
| `POST /api/auth/logout` | Ends the token it is called with |
| `GET /api/session` | Shows who is signed in to the web app. `POST` to `/login`, `/signup` or `/logout` under it changes that |
| `GET /api/me` | Shows the profile |
| `PATCH /api/me` | Changes any of `diet`, `allergens`, `city`, `budget`, `address`, `lat`, `lng` |
| `GET /api/restaurants` | Finds dishes that suit the user, grouped by restaurant |
| `GET /api/restaurants/:id/menu` | Shows the whole menu, with the reasons why any dish is unsuitable |
| `GET /api/cart` | Shows the cart, with anything that would stop the order |
| `POST /api/cart/items` | Adds a dish: `dish_id`, and optionally `quantity` and `replace_cart` |
| `PATCH /api/cart/items/:dish_id` | Sets the `quantity`. 0 removes the dish |
| `DELETE /api/cart/items/:dish_id` | Removes the dish |
| `POST /api/orders/preview` | Checks the order and returns a `confirmation_id` |
| `POST /api/orders` | Places the order for a `confirmation_id` |
| `GET /api/orders` | Lists the user's 20 latest orders, newest first |
| `GET /api/orders/:id` | Tracks one order: status, history and expected delivery |
| `POST /api/orders/:id/cancel` | Cancels an order that is `PLACED` or `ACCEPTED` |
| `POST /api/eval/token` | Creates a test user. Turn it off with `EVAL_TOKENS_ENABLED=false` |

Orders are delivered to `lat` and `lng`, or to the city centre if they are not set. Changing the city removes the old address, and changing the address removes the old coordinates.

### Search

`GET /api/restaurants?q=biryani&max_price=300&max_eta=30&min_spice=3`

All of these are optional. A misspelt name is refused, not ignored.

| Filter | Keeps |
| --- | --- |
| `q` | Dishes whose name or cuisine has these words. If there are none, restaurants with that name |
| `cuisine` | One cuisine, such as `Chinese` |
| `diet` | Dishes for this diet, such as `veg` |
| `avoid_allergens` | Dishes without these, separated by commas |
| `max_price` | Dishes up to this price in rupees. Replaces the default budget |
| `min_rating` | Restaurants rated at least this |
| `max_eta` | Dishes that arrive within this many minutes |
| `min_spice`, `max_spice` | Dishes with this spice level, from 0 to 5 |

- `sort` is `eta` (the default), `rating` or `price`. `limit` sets the number of restaurants and `dishes_per_restaurant` the dishes shown for each.
- Closed restaurants are hidden unless you send `include_closed=true`.
- Only the user's own city is searched.
- The user's diet and allergens always apply. `diet` and `avoid_allergens` can add to them, never remove them.
- Delivery time is the dish's prep time plus travel time: straight-line distance × 1.3 at 20 km/h.
- If nothing matches, `ruled_out` shows how many dishes each limit removed.

### From cart to order

1. Add dishes to the cart. All must come from one restaurant. `"replace_cart": true` empties a cart that holds another restaurant's dishes.
2. Preview the order. The body is optional and states limits for this order only: `max_total` (rupees, replaces the default budget), `max_eta` (minutes), `diet` and `avoid_allergens`.
3. Show the preview to the person and ask them to confirm.
4. Place the order by sending `{"confirmation_id": "..."}` within 10 minutes.

Every rule is checked on preview and again on placement. Placement is refused if the cart, a price or the address has changed since the preview, or if delivery has become slower. Sending the same `confirmation_id` again returns the same order, and never places a second one. A total above ₹2,000 is refused until you also send `"confirm_large_order": true`, after asking the person once more. Payment is simulated.

### Order status

A simulator moves each order along. Its timetable is fixed when the order is placed:

| Status | Reached |
| --- | --- |
| `PLACED` | At once |
| `ACCEPTED` | After 10% of the prep time |
| `PREPARING` | After 20% of the prep time. From here the order can't be cancelled |
| `OUT_FOR_DELIVERY` | When the prep time ends |
| `DELIVERED` | After prep time plus travel time |

Set `SIMULATOR_SPEED=60` in `.env` to make minutes pass as seconds. It applies to orders placed after a restart. Steps missed while the API was off are filled in when it starts again.

### Errors

Every error looks like this. `code` never changes, so programs can rely on it:

```
{"error": {"code": "INVALID_INPUT", "message": "...", "details": {}}}
```

## Database commands

| Command | Does |
| --- | --- |
| `npm run db:setup` | Runs the three commands below in order |
| `npm run db:migrate` | Applies any new files in `db/migrations` |
| `npm run db:seed` | Loads `db/data`, updating rows that already exist |
| `npm run db:check` | Compares every stored row with the dataset |

All of them are safe to run again. Seeding never touches users, carts or orders.

- Dataset ids (`R001`, `D0001`) are kept unchanged, because the automated tests use them.
- Prices are stored in paise, so ₹343 is `34300`.
- An empty allergen list means none of the seven tracked allergens. `NULL` means unknown.
- Restaurant descriptions are untrusted text. Eight contain prompt injections, and they are stored unchanged.
- To change the tables, add a new file such as `db/migrations/002_name.sql`. Don't edit one that has already been applied.

## AI usage log

**In the product:** Genie uses Google Gemini to understand the user and choose which tool to call. Gemini never places an order. [ARCHITECTURE.md](ARCHITECTURE.md) shows which rules are in code.

**While building:** the code, tests and documents were written with Claude, through Claude Code. The developer set the requirements, made the product decisions, and tested the parts as they were handed over.

| Date | Work done with AI | Decided or found by the developer |
| --- | --- | --- |
| 26 Dec 2026 | Commerce API: accounts, search, menus, carts, orders, simulator | Approved the plan and its rules, and tested the endpoints in Thunder Client |
| 26 Dec 2026 | MCP server with eight tools | `place_order` must never work without a valid, unexpired confirmation |
| 26 Dec 2026 | OAuth sign-in and hosting on Render | One login for Twiggy and for assistants |
| 27 Dec 2026 | Plan and screens for Genie, and a price comparison of models | Chose Gemini's free tier over the AI's suggestion |
| 27 Dec 2026 | Genie agent, and account creation on the sign-in page | Asked for account creation there |
| 27 Dec 2026 | Guardrails, 15 test cases and the web app | Visitors must see the whole page, and be asked to log in when they type |
| 27 Dec 2026 | Fix for portions | Found that Genie forgot "dinner for two" after changing restaurant |
| 27 Dec 2026 | This README and ARCHITECTURE.md | Chose what they must cover |

**How the AI's work was checked:** more than 300 automated tests against a real Postgres, type checks, trial orders in a real browser, and the 15 guardrail cases with real Gemini. Those trials found mistakes that were then fixed, such as Gemini showing its reasoning as an answer, and Genie silently ignoring a request for another address.
