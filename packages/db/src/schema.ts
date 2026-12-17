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

/** The one person this server belongs to. Data tables keep a user_id so the schema stays simple. */
export const users = pgTable("users", {
  id: id(),
  displayName: text("display_name").notNull(),
  /** owner: the person who set the server up (can remove people); member: joined by invite. */
  role: text("role").notNull().default("member"),
  /** Who sent the invite this user joined with. */
  invitedBy: uuid("invited_by"),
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
    /** long_term: a multi-season ambition; season: this season; short_term: weeks. */
    horizon: text("horizon").notNull().default("season"),
    seasonId: uuid("season_id"),
    /** A sub-goal points to the goal it serves ("400 m under 6:00" for "Ötillö Utö under 2 h"). One level deep. */
    parentId: uuid("parent_id"),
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

export const reminderKind = pgEnum("reminder_kind", ["followup_am", "followup_pm", "weekly_review", "custom"]);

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
    /** The goal or sub-goal this session trains for. */
    goalId: uuid("goal_id").references(() => goals.id, { onDelete: "set null" }),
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
    exerciseId: uuid("exercise_id"),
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
    /** Where the numbers came from: livsmedelsverket, label or estimate. */
    nutritionSource: text("nutrition_source"),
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
  "weekly_review",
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

export const aiProviderKind = pgEnum("ai_provider_kind", ["anthropic", "openai", "openai_compatible", "gemini"]);

/** The AI one user's coach talks to: each user connects their own. */
export const aiProviders = pgTable("ai_providers", {
  id: id(),
  userId: userId(),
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

// ---------- Pairing (the only way in: a code, one phone per person) ----------

export const pairingPurpose = pgEnum("pairing_purpose", ["setup", "recovery", "invite"]);

/**
 * One-time codes shown as a QR code. setup: printed on first start, makes the owner.
 * recovery: printed by the `pair` command for one user. invite: made in the app by a user,
 * makes a new user. Claiming one signs that user's phone in and signs out their previous phone.
 */
export const pairingTokens = pgTable("pairing_tokens", {
  id: id(),
  purpose: pairingPurpose("purpose").notNull(),
  /** recovery: the user signing in again. */
  forUserId: uuid("for_user_id").references(() => users.id, { onDelete: "cascade" }),
  /** invite: who made it. */
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "cascade" }),
  /** SHA-256 of the token; the token itself is shown once. */
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: createdAt(),
});

// ---------- Server settings and push notifications ----------

/** Server-wide values the app generates itself (e.g. the Web Push key pair, private half encrypted). */
export const appConfig = pgTable("app_config", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: updatedAt(),
});

/** The paired phone's Web Push subscription (one per signed-in device). */
export const pushSubscriptions = pgTable("push_subscriptions", {
  id: id(),
  userId: userId(),
  endpoint: text("endpoint").notNull().unique(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  userAgent: text("user_agent"),
  createdAt: createdAt(),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
});

// ---------- Garmin ----------

/** The user's Garmin connection: login tokens (encrypted), never the password. */
export const garminAccounts = pgTable("garmin_accounts", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  tokensEnc: text("tokens_enc").notNull(),
  displayName: text("display_name"),
  connectedAt: createdAt(),
  lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
  lastSyncSummary: text("last_sync_summary"),
  lastError: text("last_error"),
  lastErrorAt: timestamp("last_error_at", { withTimezone: true }),
});

// ---------- Photos (meal photos in the chat) ----------

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

/** Photos sent in the chat, kept on the server (already shrunk on the phone). */
export const images = pgTable(
  "images",
  {
    id: id(),
    userId: userId(),
    mime: text("mime").notNull(),
    data: bytea("data").notNull(),
    bytes: integer("bytes").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("images_user_idx").on(t.userId)],
);

// ---------- Food database (Livsmedelsverket, shared by everyone on the server) ----------

/** Foods from Livsmedelsverket's food composition database, values per 100 g. */
export const foods = pgTable(
  "foods",
  {
    id: integer("id").primaryKey(), // Livsmedelsverket's food number
    nameSv: text("name_sv").notNull(),
    nameEn: text("name_en"),
    /** Lower-case "swedish name | english name", for fuzzy search. */
    search: text("search").notNull(),
    kcal: real("kcal"),
    proteinG: real("protein_g"),
    carbsG: real("carbs_g"),
    fatG: real("fat_g"),
    fiberG: real("fiber_g"),
    sugarG: real("sugar_g"),
    saltG: real("salt_g"),
    alcoholG: real("alcohol_g"),
    /** Livsmedelsverket's version stamp: only changed foods are fetched again. */
    version: text("version").notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [index("foods_search_trgm_idx").using("gin", t.search.op("gin_trgm_ops"))],
);

// ---------- Seasons, phases and events (any sport) ----------

/** A training season: a period built around a few target events or goals. */
export const seasons = pgTable(
  "seasons",
  {
    id: id(),
    userId: userId(),
    name: text("name").notNull(),
    sport: text("sport"),
    startsOn: date("starts_on").notNull(),
    endsOn: date("ends_on").notNull(),
    focus: text("focus"),
    notes: text("notes"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("seasons_user_idx").on(t.userId, t.startsOn)],
);

/** A block of a season: base, build, peak, taper, competition, recovery, off-season or anything else. */
export const seasonPhases = pgTable(
  "season_phases",
  {
    id: id(),
    userId: userId(),
    seasonId: uuid("season_id").notNull().references(() => seasons.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind").notNull().default("other"),
    startsOn: date("starts_on").notNull(),
    endsOn: date("ends_on").notNull(),
    focus: text("focus"),
    weeklyHours: real("weekly_hours"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("season_phases_season_idx").on(t.seasonId, t.startsOn)],
);

/** A race, competition, test day, trip or other date to train towards. */
export const events = pgTable(
  "events",
  {
    id: id(),
    userId: userId(),
    seasonId: uuid("season_id").references(() => seasons.id, { onDelete: "set null" }),
    goalId: uuid("goal_id").references(() => goals.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    date: date("date").notNull(),
    sport: text("sport"),
    /** A = the main target, B = important, C = training race or tune-up. */
    priority: text("priority").notNull().default("B"),
    format: text("format"),
    location: text("location"),
    target: text("target"),
    result: text("result"),
    status: text("status").notNull().default("planned"),
    notes: text("notes"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("events_user_date_idx").on(t.userId, t.date)],
);

// ---------- GPS routes ----------

/**
 * A training session's GPS route from Garmin, about 1,000 points of
 * [lat, lon, elevation m, distance m, seconds from start, heart rate, paused].
 * An empty list means "checked, no GPS" so it isn't fetched again.
 */
export const routes = pgTable("routes", {
  sessionId: uuid("session_id")
    .primaryKey()
    .references(() => trainingSessions.id, { onDelete: "cascade" }),
  userId: userId(),
  points: jsonb("points").notNull(),
  createdAt: createdAt(),
});

// ---------- Exercise library ----------

/** An exercise the user does, in any sport: a lift, a drill, a mobility move. */
export const exercises = pgTable(
  "exercises",
  {
    id: id(),
    userId: userId(),
    name: text("name").notNull(),
    /** Lower-case singular form of the name, for matching ("calf raises" = "calf raise"). */
    key: text("key").notNull(),
    /** Other names, as keys too ("rdl" for Romanian deadlift). */
    aliases: text("aliases").array().notNull().default(sql`'{}'::text[]`),
    category: text("category").notNull().default("strength"),
    equipment: text("equipment"),
    focus: text("focus"),
    cues: text("cues"),
    /** The exercise Garmin's catalogue knows it as, for workouts on the watch. */
    garminName: text("garmin_name"),
    notes: text("notes"),
    archived: boolean("archived").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("exercises_user_key_idx").on(t.userId, t.key)],
);

/**
 * What the coach recommends for an exercise. Every change is a new row, so the
 * history of recommendations is kept; the newest row is the current target.
 */
export const exerciseTargets = pgTable(
  "exercise_targets",
  {
    id: id(),
    userId: userId(),
    exerciseId: uuid("exercise_id").notNull().references(() => exercises.id, { onDelete: "cascade" }),
    sets: smallint("sets"),
    repsMin: smallint("reps_min"),
    repsMax: smallint("reps_max"),
    weightKg: real("weight_kg"),
    durationS: integer("duration_s"),
    distanceM: real("distance_m"),
    /** Anything else about the load: "bodyweight", "RPE 8", "per hand", "1:45/100 m". */
    load: text("load"),
    restS: smallint("rest_s"),
    /** Raise the weight by this much once every set reaches reps_max (automatic progression). */
    stepKg: real("step_kg"),
    /** The rule in words, e.g. "add weight once 10+ reps". */
    progression: text("progression"),
    reason: text("reason"),
    setBy: text("set_by").notNull().default("coach"), // coach | auto | user | seed
    createdAt: createdAt(),
  },
  (t) => [index("exercise_targets_ex_idx").on(t.exerciseId, t.createdAt)],
);

// ---------- Friends and joint workouts ----------

/** A friendship between two people on the server: pending until the other accepts. */
export const friendships = pgTable(
  "friendships",
  {
    id: id(),
    requesterId: uuid("requester_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    addresseeId: uuid("addressee_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("pending"), // pending | accepted
    createdAt: createdAt(),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("friendships_pair_idx").on(t.requesterId, t.addresseeId)],
);

/**
 * A session two friends do together, proposed by one person's coach. Each person gets their own
 * version (own weights, paces, goal); it lands in both plans when the friend accepts.
 */
export const jointSessions = pgTable(
  "joint_sessions",
  {
    id: id(),
    fromUserId: uuid("from_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    toUserId: uuid("to_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    date: date("date").notNull(),
    sport: text("sport").notNull(),
    title: text("title").notNull(),
    /** The shared outline both do together. */
    plan: text("plan").notNull(),
    fromDetails: text("from_details"),
    toDetails: text("to_details"),
    fromGoalId: uuid("from_goal_id").references(() => goals.id, { onDelete: "set null" }),
    toGoalId: uuid("to_goal_id").references(() => goals.id, { onDelete: "set null" }),
    status: text("status").notNull().default("proposed"), // proposed | accepted | declined | cancelled
    createdAt: createdAt(),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
  },
  (t) => [index("joint_sessions_to_idx").on(t.toUserId, t.status)],
);
