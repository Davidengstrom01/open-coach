CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
CREATE TABLE "foods" (
	"id" integer PRIMARY KEY NOT NULL,
	"name_sv" text NOT NULL,
	"name_en" text,
	"search" text NOT NULL,
	"kcal" real,
	"protein_g" real,
	"carbs_g" real,
	"fat_g" real,
	"fiber_g" real,
	"sugar_g" real,
	"salt_g" real,
	"alcohol_g" real,
	"version" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "meals" ADD COLUMN "nutrition_source" text;--> statement-breakpoint
CREATE INDEX "foods_search_trgm_idx" ON "foods" USING gin ("search" gin_trgm_ops);