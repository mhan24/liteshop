import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { orderItems } from "./schema";

export const supportCases = pgTable(
  "support_cases",
  {
    id: serial("id").primaryKey(),
    itemId: integer("item_id")
      .notNull()
      .references(() => orderItems.id, { onDelete: "cascade" }),
    reason: text("reason").notNull(),
    status: text("status", { enum: ["open", "closed"] })
      .notNull()
      .default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("support_open_item_uq")
      .on(t.itemId)
      .where(sql`status = 'open'`),
    index("support_item_idx").on(t.itemId),
  ]
);

export const supportEvents = pgTable(
  "support_events",
  {
    id: serial("id").primaryKey(),
    caseId: integer("case_id")
      .notNull()
      .references(() => supportCases.id, { onDelete: "cascade" }),
    action: text("action", { enum: ["reply", "supplement", "refund", "close"] }).notNull(),
    actor: text("actor").notNull(),
    message: text("message").notNull(),
    refundCents: bigint("refund_cents", { mode: "number" }),
    refundRef: text("refund_ref"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("support_case_idx").on(t.caseId),
    uniqueIndex("support_refund_ref_uq").on(t.refundRef),
    check(
      "support_event_refund",
      sql`(action = 'refund' AND refund_cents IS NOT NULL AND refund_cents > 0 AND refund_ref IS NOT NULL) OR (action <> 'refund' AND refund_cents IS NULL AND refund_ref IS NULL)`
    ),
  ]
);
