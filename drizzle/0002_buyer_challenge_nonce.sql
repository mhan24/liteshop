TRUNCATE TABLE "buyer_challenges";--> statement-breakpoint
ALTER TABLE "buyer_challenges" ADD COLUMN "nonce" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "buyer_challenges" DROP COLUMN "code_hash";