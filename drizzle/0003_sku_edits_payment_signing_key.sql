ALTER TABLE "payments" ADD COLUMN "callback_token_enc" text;--> statement-breakpoint
ALTER TABLE "skus" ADD COLUMN "edit_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
UPDATE "payments" SET "callback_token_enc" = (
  SELECT NULLIF("data"->>'litepayTokenEnc', '') FROM "app_config" WHERE "id" = 1
) WHERE "channel" = 'litepay';
