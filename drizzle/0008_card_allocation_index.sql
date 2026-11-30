-- Keep reads available while building. Dropping the old index takes a stronger lock.
CREATE INDEX "cards_sku_status_id_idx" ON "cards" USING btree ("sku_id","status","id");--> statement-breakpoint
DROP INDEX "cards_sku_status_idx";
