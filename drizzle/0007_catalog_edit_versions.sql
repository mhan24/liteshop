ALTER TABLE "categories" ADD COLUMN "edit_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "edit_version" integer DEFAULT 1 NOT NULL;