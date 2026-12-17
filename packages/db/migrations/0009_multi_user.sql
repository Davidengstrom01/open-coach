ALTER TYPE "public"."pairing_purpose" ADD VALUE 'invite';--> statement-breakpoint
ALTER TABLE "ai_providers" ADD COLUMN "user_id" uuid;--> statement-breakpoint
UPDATE "ai_providers" SET "user_id" = (SELECT "id" FROM "users" ORDER BY "created_at" LIMIT 1);--> statement-breakpoint
DELETE FROM "ai_providers" WHERE "user_id" IS NULL;--> statement-breakpoint
ALTER TABLE "ai_providers" ALTER COLUMN "user_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "pairing_tokens" ADD COLUMN "for_user_id" uuid;--> statement-breakpoint
ALTER TABLE "pairing_tokens" ADD COLUMN "created_by" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "role" text DEFAULT 'member' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "invited_by" uuid;--> statement-breakpoint
UPDATE "users" SET "role" = 'owner' WHERE "id" = (SELECT "id" FROM "users" ORDER BY "created_at" LIMIT 1);--> statement-breakpoint
ALTER TABLE "ai_providers" ADD CONSTRAINT "ai_providers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pairing_tokens" ADD CONSTRAINT "pairing_tokens_for_user_id_users_id_fk" FOREIGN KEY ("for_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pairing_tokens" ADD CONSTRAINT "pairing_tokens_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;