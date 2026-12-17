CREATE TABLE "exercise_targets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"exercise_id" uuid NOT NULL,
	"sets" smallint,
	"reps_min" smallint,
	"reps_max" smallint,
	"weight_kg" real,
	"duration_s" integer,
	"distance_m" real,
	"load" text,
	"rest_s" smallint,
	"step_kg" real,
	"progression" text,
	"reason" text,
	"set_by" text DEFAULT 'coach' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "exercises" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"key" text NOT NULL,
	"aliases" text[] DEFAULT '{}'::text[] NOT NULL,
	"category" text DEFAULT 'strength' NOT NULL,
	"equipment" text,
	"focus" text,
	"cues" text,
	"garmin_name" text,
	"notes" text,
	"archived" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "strength_sets" ADD COLUMN "exercise_id" uuid;--> statement-breakpoint
ALTER TABLE "exercise_targets" ADD CONSTRAINT "exercise_targets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exercise_targets" ADD CONSTRAINT "exercise_targets_exercise_id_exercises_id_fk" FOREIGN KEY ("exercise_id") REFERENCES "public"."exercises"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exercises" ADD CONSTRAINT "exercises_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "exercise_targets_ex_idx" ON "exercise_targets" USING btree ("exercise_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "exercises_user_key_idx" ON "exercises" USING btree ("user_id","key");