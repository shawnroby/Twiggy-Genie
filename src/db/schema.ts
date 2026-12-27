// Typed view of the tables for queries. The tables themselves are created by db/migrations.
import {
  boolean, customType, doublePrecision, integer, jsonb, numeric, pgTable, smallint, text, time, timestamp, uuid,
} from "drizzle-orm/pg-core";
import type { Item, Pending } from "../genie/items.ts";
import type { ChatLimits } from "../genie/limits.ts";

export const ALLERGENS = ["dairy", "egg", "gluten", "peanut", "shellfish", "soy", "tree_nut"] as const;

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

export const cities = pgTable("cities", {
  name: text().primaryKey(),
  lat: doublePrecision().notNull(),
  lng: doublePrecision().notNull(),
});

export const restaurants = pgTable("restaurants", {
  id: text().primaryKey(),
  name: text().notNull(),
  city: text().notNull(),
  cuisine: text().notNull(),
  /** Untrusted. Some rows contain prompt injections. */
  description: text().notNull(),
  lat: doublePrecision().notNull(),
  lng: doublePrecision().notNull(),
  rating: numeric({ mode: "number" }).notNull(),
  opensAt: time("opens_at").notNull(),
  closesAt: time("closes_at").notNull(),
  isOpen: boolean("is_open").notNull(),
  priceBand: smallint("price_band").notNull(),
});

export const dishes = pgTable("dishes", {
  id: text().primaryKey(),
  restaurantId: text("restaurant_id").notNull(),
  name: text().notNull(),
  vegType: text("veg_type", { enum: ["veg", "egg", "nonveg"] }).notNull(),
  jainFriendly: boolean("jain_friendly").notNull(),
  spiceLevel: smallint("spice_level").notNull(),
  /** Empty: none of the seven. Null: unknown. */
  allergens: text({ enum: ALLERGENS }).array(),
  pricePaise: integer("price_paise").notNull(),
  prepMinutes: smallint("prep_minutes").notNull(),
  rating: numeric({ mode: "number" }).notNull(),
  isAvailable: boolean("is_available").notNull(),
});

export const users = pgTable("users", {
  id: uuid().primaryKey().defaultRandom(),
  email: text(),
  passwordHash: text("password_hash"),
  diet: text({ enum: ["jain", "veg", "eggetarian", "nonveg"] }).notNull(),
  allergens: text({ enum: ALLERGENS }).array().notNull(),
  defaultBudgetPaise: integer("default_budget_paise"),
  city: text().notNull(),
  address: text(),
  lat: doublePrecision(),
  lng: doublePrecision(),
  isTest: boolean("is_test").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const apiTokens = pgTable("api_tokens", {
  tokenHash: bytea("token_hash").primaryKey(),
  userId: uuid("user_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  /** Set when the token belongs to a connected app. */
  grantId: uuid("grant_id"),
});

export const oauthClients = pgTable("oauth_clients", {
  id: text().primaryKey(),
  /** Untrusted. The app chose it. */
  name: text().notNull(),
  redirectUris: text("redirect_uris").array().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** One user's approval of one app. */
export const oauthGrants = pgTable("oauth_grants", {
  id: uuid().primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  clientId: text("client_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
});

export const oauthCodes = pgTable("oauth_codes", {
  codeHash: bytea("code_hash").primaryKey(),
  grantId: uuid("grant_id").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
});

export const oauthRefreshTokens = pgTable("oauth_refresh_tokens", {
  tokenHash: bytea("token_hash").primaryKey(),
  grantId: uuid("grant_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
});

export const carts = pgTable("carts", {
  id: uuid().primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  /** Null while the cart is empty. */
  restaurantId: text("restaurant_id"),
  /** Raised on every change. */
  version: integer().notNull().default(1),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const cartItems = pgTable("cart_items", {
  cartId: uuid("cart_id").notNull(),
  dishId: text("dish_id").notNull(),
  restaurantId: text("restaurant_id").notNull(),
  quantity: smallint().notNull(),
});

export type OrderLine = { dish_id: string; name: string; unit_price_paise: number; quantity: number };

export const orderPreviews = pgTable("order_previews", {
  /** The confirmation id. */
  id: uuid().primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  cartId: uuid("cart_id").notNull(),
  cartVersion: integer("cart_version").notNull(),
  restaurantId: text("restaurant_id").notNull(),
  items: jsonb().$type<OrderLine[]>().notNull(),
  limits: jsonb().notNull(),
  totalPaise: integer("total_paise").notNull(),
  etaMinutes: integer("eta_minutes").notNull(),
  deliveryAddress: text("delivery_address"),
  deliveryLat: doublePrecision("delivery_lat").notNull(),
  deliveryLng: doublePrecision("delivery_lng").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/** In the order they happen. */
export const ORDER_STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"] as const;

export const orders = pgTable("orders", {
  id: uuid().primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  previewId: uuid("preview_id").notNull(),
  restaurantId: text("restaurant_id").notNull(),
  status: text({ enum: ORDER_STATUSES }).notNull().default("PLACED"),
  totalPaise: integer("total_paise").notNull(),
  deliveryAddress: text("delivery_address"),
  deliveryLat: doublePrecision("delivery_lat").notNull(),
  deliveryLng: doublePrecision("delivery_lng").notNull(),
  placedAt: timestamp("placed_at", { withTimezone: true }).notNull().defaultNow(),
  acceptedDueAt: timestamp("accepted_due_at", { withTimezone: true }).notNull(),
  preparingDueAt: timestamp("preparing_due_at", { withTimezone: true }).notNull(),
  outForDeliveryDueAt: timestamp("out_for_delivery_due_at", { withTimezone: true }).notNull(),
  deliveredDueAt: timestamp("delivered_due_at", { withTimezone: true }).notNull(),
});

export const orderItems = pgTable("order_items", {
  orderId: uuid("order_id").notNull(),
  dishId: text("dish_id").notNull(),
  name: text().notNull(),
  unitPricePaise: integer("unit_price_paise").notNull(),
  quantity: smallint().notNull(),
});

export const orderEvents = pgTable("order_events", {
  orderId: uuid("order_id").notNull(),
  status: text({ enum: ORDER_STATUSES }).notNull(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
});

export const genieConversations = pgTable("genie_conversations", {
  id: uuid().primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  model: text().notNull(),
  pending: jsonb().$type<Pending>(),
  limits: jsonb().$type<ChatLimits>().notNull().default({}),
  busyUntil: timestamp("busy_until", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const genieItems = pgTable("genie_items", {
  conversationId: uuid("conversation_id").notNull(),
  position: integer().notNull(),
  item: jsonb().$type<Item>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
