import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

const id = () => uuid("id").primaryKey().defaultRandom();
const userId = () =>
  uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

// ---------- Users and sign-in ----------

export const userRole = pgEnum("user_role", ["owner", "athlete", "coach"]);

export const users = pgTable("users", {
  id: id(),
  email: text("email").notNull().unique(),
  displayName: text("display_name").notNull(),
  passwordHash: text("password_hash").notNull(),
  /** TOTP secret, encrypted with APP_ENCRYPTION_KEY. */
  totpSecretEnc: text("totp_secret_enc"),
  totpEnabled: boolean("totp_enabled").notNull().default(false),
  role: userRole("role").notNull().default("athlete"),
  timezone: text("timezone").notNull().default("UTC"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const authSessions = pgTable(
  "auth_sessions",
  {
    /** SHA-256 of the session token; the token itself is only in the cookie. */
    id: text("id").primaryKey(),
    userId: userId(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
  },
  (t) => [index("auth_sessions_user_idx").on(t.userId)],
);

/** Reserved for passkeys (Phase 2 of sign-in). */
export const passkeys = pgTable("passkeys", {
  id: id(),
  userId: userId(),
  credentialId: text("credential_id").notNull().unique(),
  publicKey: text("public_key").notNull(),
  counter: integer("counter").notNull().default(0),
  name: text("name"),
  createdAt: createdAt(),
});

// ---------- Profile, goals, settings ----------

export const profiles = pgTable("profiles", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  birthYear: smallint("birth_year"),
  sex: text("sex"),
  heightCm: real("height_cm"),
  sports: text("sports").array().notNull().default(sql`'{}'::text[]`),
  equipment: text("equipment").array().notNull().default(sql`'{}'::text[]`),
  /** ISO weekdays 1–7 the user can train. */
  availableDays: smallint("available_days").array().notNull().default(sql`'{}'::smallint[]`),
  notes: text("notes"),
  updatedAt: updatedAt(),
});

export const goalStatus = pgEnum("goal_status", ["active", "achieved", "dropped"]);

export const goals = pgTable(
  "goals",
  {
    id: id(),
    userId: userId(),
    title: text("title").notNull(),
    sport: text("sport"),
    /** e.g. { metric: "10k_time", value: 3000, unit: "s", direction: "down" } */
    target: jsonb("target"),
    deadline: date("deadline"),
    /** Metrics the dashboards track for this goal. */
    metrics: jsonb("metrics").notNull().default(sql`'[]'::jsonb`),
    /** Benchmark tests that show progress. */
    tests: jsonb("tests").notNull().default(sql`'[]'::jsonb`),
    status: goalStatus("status").notNull().default("active"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("goals_user_idx").on(t.userId, t.status)],
);

/** Per-user settings the coach can change by request (context budget, units, ...). */
export const settings = pgTable("settings", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  data: jsonb("data").notNull().default(sql`'{}'::jsonb`),
  updatedAt: updatedAt(),
});

export const reminderKind = pgEnum("reminder_kind", ["followup_am", "followup_pm", "custom"]);

export const reminders = pgTable(
  "reminders",
  {
    id: id(),
    userId: userId(),
    kind: reminderKind("kind").notNull(),
    label: text("label").notNull(),
    /** Local time "HH:MM", or null when triggered by an event. */
    timeOfDay: text("time_of_day"),
    /** ISO weekdays 1–7; empty = every day. */
    days: smallint("days").array().notNull().default(sql`'{}'::smallint[]`),
    /** e.g. "after_activity" */
    trigger: text("trigger"),
    enabled: boolean("enabled").notNull().default(true),
    lastFiredAt: timestamp("last_fired_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("reminders_user_idx").on(t.userId)],
);

export const nutritionTargets = pgTable(
  "nutrition_targets",
  {
    id: id(),
    userId: userId(),
    validFrom: date("valid_from").notNull(),
    kcal: integer("kcal"),
    proteinG: integer("protein_g"),
    carbsG: integer("carbs_g"),
    fatG: integer("fat_g"),
    waterMl: integer("water_ml"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("nutrition_targets_user_from_idx").on(t.userId, t.validFrom)],
);

// ---------- Training ----------

export const plans = pgTable("plans", {
  id: id(),
  userId: userId(),
  goalId: uuid("goal_id").references(() => goals.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  startsOn: date("starts_on").notNull(),
  weeks: smallint("weeks"),
  /** Weekly template, progression, deloads, swap options. */
  template: jsonb("template").notNull().default(sql`'{}'::jsonb`),
  active: boolean("active").notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const plannedStatus = pgEnum("planned_status", ["planned", "done", "skipped", "moved"]);

export const plannedSessions = pgTable(
  "planned_sessions",
  {
    id: id(),
    userId: userId(),
    planId: uuid("plan_id").references(() => plans.id, { onDelete: "cascade" }),
    date: date("date").notNull(),
    sport: text("sport"),
    title: text("title").notNull(),
    purpose: text("purpose"),
    details: jsonb("details").notNull().default(sql`'{}'::jsonb`),
    /** Option A/B alternatives from the variety engine. */
    options: jsonb("options").notNull().default(sql`'[]'::jsonb`),
    status: plannedStatus("status").notNull().default("planned"),
    garminWorkoutId: text("garmin_workout_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("planned_sessions_user_date_idx").on(t.userId, t.date)],
);

export const entrySource = pgEnum("entry_source", ["chat", "manual", "garmin", "import", "photo"]);

export const trainingSessions = pgTable(
  "training_sessions",
  {
    id: id(),
    userId: userId(),
    plannedSessionId: uuid("planned_session_id").references(() => plannedSessions.id, {
      onDelete: "set null",
    }),
    date: date("date").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    sport: text("sport").notNull(),
    title: text("title"),
    durationS: integer("duration_s"),
    distanceM: real("distance_m"),
    rpe: real("rpe"),
    avgHr: smallint("avg_hr"),
    maxHr: smallint("max_hr"),
    trainingLoad: real("training_load"),
    calories: integer("calories"),
    source: entrySource("source").notNull().default("chat"),
    garminActivityId: text("garmin_activity_id").unique(),
    /** Sport-specific metrics (pace splits, power, swim strokes, ...). */
    metrics: jsonb("metrics").notNull().default(sql`'{}'::jsonb`),
    notes: text("notes"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("training_sessions_user_date_idx").on(t.userId, t.date)],
);

export const strengthSets = pgTable(
  "strength_sets",
  {
    id: id(),
    userId: userId(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => trainingSessions.id, { onDelete: "cascade" }),
    exercise: text("exercise").notNull(),
    setIndex: smallint("set_index").notNull(),
    reps: smallint("reps"),
    weightKg: real("weight_kg"),
    rpe: real("rpe"),
    isWarmup: boolean("is_warmup").notNull().default(false),
  },
  (t) => [index("strength_sets_user_exercise_idx").on(t.userId, t.exercise)],
);

/** Benchmark tests and PBs (5 km time, 5RM, FTP, ...). */
export const tests = pgTable(
  "tests",
  {
    id: id(),
    userId: userId(),
    goalId: uuid("goal_id").references(() => goals.id, { onDelete: "set null" }),
    date: date("date").notNull(),
    name: text("name").notNull(),
    value: numeric("value", { mode: "number" }).notNull(),
    unit: text("unit").notNull(),
    notes: text("notes"),
    createdAt: createdAt(),
  },
  (t) => [index("tests_user_name_idx").on(t.userId, t.name, t.date)],
);

// ---------- Diet ----------

export const meals = pgTable(
  "meals",
  {
    id: id(),
    userId: userId(),
    eatenAt: timestamp("eaten_at", { withTimezone: true }).notNull(),
    date: date("date").notNull(),
    name: text("name"),
    description: text("description").notNull(),
    kcal: integer("kcal"),
    proteinG: real("protein_g"),
    carbsG: real("carbs_g"),
    fatG: real("fat_g"),
    source: entrySource("source").notNull().default("chat"),
    createdAt: createdAt(),
  },
  (t) => [index("meals_user_date_idx").on(t.userId, t.date)],
);

export const waterLogs = pgTable(
  "water_logs",
  {
    id: id(),
    userId: userId(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    date: date("date").notNull(),
    ml: integer("ml").notNull(),
  },
  (t) => [index("water_logs_user_date_idx").on(t.userId, t.date)],
);

// ---------- Health ----------

export const healthDays = pgTable(
  "health_days",
  {
    userId: userId(),
    date: date("date").notNull(),
    sleepS: integer("sleep_s"),
    sleepScore: smallint("sleep_score"),
    hrvMs: real("hrv_ms"),
    restingHr: smallint("resting_hr"),
    bodyBattery: smallint("body_battery"),
    stress: smallint("stress"),
    steps: integer("steps"),
    readiness: smallint("readiness"),
    vo2max: real("vo2max"),
    trainingStatus: text("training_status"),
    activeKcal: integer("active_kcal"),
    weightKg: real("weight_kg"),
    bodyFatPct: real("body_fat_pct"),
    measurements: jsonb("measurements").notNull().default(sql`'{}'::jsonb`),
    /** Raw payload from Garmin for fields not mapped yet. */
    raw: jsonb("raw"),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.date] })],
);

// ---------- Chat and memory ----------

export const messageRole = pgEnum("message_role", ["user", "assistant", "tool", "event"]);
export const messageKind = pgEnum("message_kind", [
  "chat",
  "followup_am",
  "followup_pm",
  "reminder",
  "receipt",
]);

/** Every message in the one continuous chat. Kept forever unless the user deletes it. */
export const messages = pgTable(
  "messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: userId(),
    createdAt: createdAt(),
    role: messageRole("role").notNull(),
    kind: messageKind("kind").notNull().default("chat"),
    content: text("content").notNull().default(""),
    /** Assistant tool calls, provider-neutral. */
    toolCalls: jsonb("tool_calls"),
    /** For role=tool: which call this answers, and a one-line receipt for trimmed context. */
    toolCallId: text("tool_call_id"),
    toolName: text("tool_name"),
    receipt: text("receipt"),
    attachments: jsonb("attachments"),
    provider: text("provider"),
    model: text("model"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    search: tsvector("search").generatedAlwaysAs(
      sql`to_tsvector('simple', coalesce(content, '') || ' ' || coalesce(receipt, ''))`,
    ),
  },
  (t) => [
    index("messages_user_created_idx").on(t.userId, t.createdAt),
    index("messages_search_idx").using("gin", t.search),
  ],
);

export const memoryCategory = pgEnum("memory_category", [
  "health",
  "preference",
  "schedule",
  "equipment",
  "other",
]);

/** Long-term facts the structured logs cannot hold. */
export const memories = pgTable(
  "memories",
  {
    id: id(),
    userId: userId(),
    category: memoryCategory("category").notNull().default("other"),
    content: text("content").notNull(),
    active: boolean("active").notNull().default(true),
    sourceMessageId: bigint("source_message_id", { mode: "number" }).references(() => messages.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("memories_user_active_idx").on(t.userId, t.active)],
);

export const dailySummaries = pgTable(
  "daily_summaries",
  {
    userId: userId(),
    date: date("date").notNull(),
    summary: text("summary").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.date] })],
);

// ---------- AI providers and audit ----------

export const aiProviderKind = pgEnum("ai_provider_kind", ["anthropic", "openai", "openai_compatible"]);

export const aiProviders = pgTable("ai_providers", {
  id: id(),
  kind: aiProviderKind("kind").notNull(),
  label: text("label").notNull(),
  baseUrl: text("base_url"),
  model: text("model").notNull(),
  /** Encrypted with APP_ENCRYPTION_KEY; never sent to the phone. */
  apiKeyEnc: text("api_key_enc"),
  isDefault: boolean("is_default").notNull().default(false),
  monthlyLimitUsd: numeric("monthly_limit_usd", { mode: "number" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Every write the coach makes, so it can be undone. */
export const auditLog = pgTable(
  "audit_log",
  {
    id: id(),
    userId: userId(),
    messageId: bigint("message_id", { mode: "number" }).references(() => messages.id, {
      onDelete: "set null",
    }),
    tool: text("tool").notNull(),
    tableName: text("table_name").notNull(),
    rowId: text("row_id").notNull(),
    action: text("action").notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
    undoneAt: timestamp("undone_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("audit_log_user_created_idx").on(t.userId, t.createdAt)],
);

// ---------- One-time tokens (setup, invites, device pairing) ----------

export const oneTimeTokenKind = pgEnum("one_time_token_kind", ["invite", "pair"]);

export const oneTimeTokens = pgTable("one_time_tokens", {
  id: id(),
  kind: oneTimeTokenKind("kind").notNull(),
  /** SHA-256 of the token; the token itself is shown once. */
  tokenHash: text("token_hash").notNull().unique(),
  /** For "pair": the user the new device signs in as. */
  userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "cascade" }),
  /** For "invite": the role the new user gets. */
  role: userRole("role"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: createdAt(),
});
