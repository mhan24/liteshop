CREATE TABLE "telegram_cooldowns" (
	"target" text PRIMARY KEY NOT NULL,
	"retry_at" timestamp with time zone NOT NULL
);
