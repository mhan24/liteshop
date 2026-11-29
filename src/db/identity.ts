import { index, integer, pgTable, primaryKey, serial, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { orders } from "./schema";

export const buyers = pgTable("buyers", {
  id: serial("id").primaryKey(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  verifiedAt: timestamp("verified_at", { withTimezone: true }).notNull().defaultNow(),
});

export const buyerChallenges = pgTable(
  "buyer_challenges",
  {
    email: text("email").notNull(),
    purpose: text("purpose", { enum: ["register", "reset"] }).notNull(),
    nonce: uuid("nonce").notNull().defaultRandom(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.email, t.purpose] })]
);

export const buyerSessions = pgTable(
  "buyer_sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    buyerId: integer("buyer_id")
      .notNull()
      .references(() => buyers.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("buyer_sessions_buyer_idx").on(t.buyerId)]
);

export const orderOwners = pgTable(
  "order_owners",
  {
    orderId: uuid("order_id")
      .primaryKey()
      .references(() => orders.id, { onDelete: "cascade" }),
    buyerId: integer("buyer_id")
      .notNull()
      .references(() => buyers.id, { onDelete: "cascade" }),
  },
  (t) => [index("order_owners_buyer_idx").on(t.buyerId)]
);
