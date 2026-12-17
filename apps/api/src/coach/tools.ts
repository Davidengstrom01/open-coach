import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { Ajv, type ValidateFunction } from "ajv";
import {
  events,
  exercises,
  exerciseTargets,
  seasonPhases,
  seasons,
  goals,
  healthDays,
  meals,
  memories,
  messages,
  nutritionTargets,
  plannedSessions,
  plans,
  profiles,
  reminders,
  strengthSets,
  tests,
  trainingSessions,
  waterLogs,
  type Db,
} from "@open-coach/db";
import { recordBatch, recordWrite } from "./audit.js";
import { garminDeps, runGarminSync } from "../garmin/sync.js";
import { prepareWatchWorkout } from "../garmin/workouts.js";
import { garminAccounts } from "@open-coach/db";
import { addDays } from "./time.js";
import { forPortion, hasFoods, searchFoods } from "../food/search.js";
import { PHASE_KINDS, seasonOverview } from "./season.js";
import { ownGoal, uncovered } from "../goals/priorities.js";
import { friendsOverview, jointData, proposeJoint, sharingOf } from "../friends/friends.js";

/** One of the user's accepted friends, by name (case-insensitive) or id. */
async function findFriend(ctx: ToolContext, who: string): Promise<{ id: string; name: string } | { error: string }> {
  const o = await friendsOverview(ctx.db, ctx.userId);
  const w = who.trim().toLowerCase();
  const hit = o.friends.filter((f) => f.id === who || f.name.toLowerCase() === w || f.name.toLowerCase().startsWith(w));
  if (hit.length === 1) return { id: hit[0]!.id, name: hit[0]!.name };
  if (!o.friends.length) return { error: "The user has no friends on this server yet. They add friends in Settings → People." };
  return { error: `No single friend called "${who}". Friends: ${o.friends.map((f) => f.name).join(", ")}` };
}
import { weekSummary } from "./week.js";
import { applyProgression, currentTargets, exerciseHistory, exKey, findExercise, findOrCreate, nextStepText, targetText } from "../exercises/library.js";

/** Monday of the week containing `date`. */
function mondayOf(date: string) {
  const d = new Date(`${date}T12:00:00Z`);
  return addDays(date, -((d.getUTCDay() + 6) % 7));
}

const SOURCE_LABEL: Record<string, string> = { livsmedelsverket: "Livsmedelsverket", label: "from label", estimate: "estimate" };

export interface ToolContext {
  db: Db;
  userId: string;
  tz: string;
  today: string;
}

export interface ToolOutcome {
  /** What the AI sees. */
  result: unknown;
  /** One line shown to the user in the chat ("Logged meal · 720 kcal"). Only for writes. */
  receipt?: string;
  /** Lets the user undo the write from the receipt. */
  auditId?: string;
  /** Further writes the tool made on its own (e.g. a raised target), each with its own receipt and Undo. */
  extra?: { receipt: string; auditId: string }[];
}

export interface ToolDef {
  name: string;
  description: string;
  input_schema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
  run: (ctx: ToolContext, input: any) => Promise<ToolOutcome>;
}

const DATE = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "YYYY-MM-DD in the user's time zone; omit for today" };
const num = (description: string, extra: object = {}) => ({ type: "number", description, ...extra });
const str = (description: string, extra: object = {}) => ({ type: "string", description, ...extra });

const fmt = (n: number | null | undefined, unit: string) => (n == null ? null : `${Math.round(n * 10) / 10} ${unit}`);
const parts = (...p: (string | null | undefined | false)[]) => p.filter(Boolean).join(" · ");

async function dayData(ctx: ToolContext, date: string) {
  const { db, userId } = ctx;
  const [m, w, t, h, target] = await Promise.all([
    db.select().from(meals).where(and(eq(meals.userId, userId), eq(meals.date, date))).orderBy(asc(meals.eatenAt)),
    db.select().from(waterLogs).where(and(eq(waterLogs.userId, userId), eq(waterLogs.date, date))),
    db.select().from(trainingSessions).where(and(eq(trainingSessions.userId, userId), eq(trainingSessions.date, date))),
    db.select().from(healthDays).where(and(eq(healthDays.userId, userId), eq(healthDays.date, date))),
    db
      .select()
      .from(nutritionTargets)
      .where(and(eq(nutritionTargets.userId, userId), lte(nutritionTargets.validFrom, date)))
      .orderBy(desc(nutritionTargets.validFrom))
      .limit(1),
  ]);
  const sessionIds = t.map((s) => s.id);
  const sets = sessionIds.length
    ? await db.select().from(strengthSets).where(inArray(strengthSets.sessionId, sessionIds)).orderBy(asc(strengthSets.setIndex))
    : [];
  const sum = (k: "kcal" | "proteinG" | "carbsG" | "fatG") => m.reduce((a, r) => a + (Number(r[k]) || 0), 0);
  return {
    date,
    meals: m.map((r) => ({ id: r.id, time: r.eatenAt, description: r.description, kcal: r.kcal, protein_g: r.proteinG, carbs_g: r.carbsG, fat_g: r.fatG })),
    totals: { kcal: sum("kcal"), protein_g: sum("proteinG"), carbs_g: sum("carbsG"), fat_g: sum("fatG"), water_ml: w.reduce((a, r) => a + r.ml, 0) },
    targets: target[0] ? { kcal: target[0].kcal, protein_g: target[0].proteinG, carbs_g: target[0].carbsG, fat_g: target[0].fatG, water_ml: target[0].waterMl } : null,
    training: t.map((s) => ({
      id: s.id,
      sport: s.sport,
      title: s.title,
      duration_min: s.durationS ? Math.round(s.durationS / 60) : null,
      distance_km: s.distanceM ? s.distanceM / 1000 : null,
      rpe: s.rpe,
      notes: s.notes,
      sets: sets.filter((x) => x.sessionId === s.id).map((x) => ({ exercise: x.exercise, reps: x.reps, weight_kg: x.weightKg })),
    })),
    health: h[0] ?? null,
  };
}

/** The active plan's id, making a plan if there is none yet. */
async function activePlanId(ctx: ToolContext): Promise<string> {
  const [p] = await ctx.db.select({ id: plans.id }).from(plans).where(and(eq(plans.userId, ctx.userId), eq(plans.active, true))).orderBy(desc(plans.createdAt)).limit(1);
  if (p) return p.id;
  const [created] = await ctx.db.insert(plans).values({ userId: ctx.userId, name: "Training plan", startsOn: ctx.today }).returning({ id: plans.id });
  return created!.id;
}

export const TOOLS: ToolDef[] = [
  {
    name: "get_day",
    description: "Everything logged for one day: meals and totals vs targets, water, training sessions with sets, and health data.",
    input_schema: { type: "object", properties: { date: DATE }, additionalProperties: false },
    run: async (ctx, i) => ({ result: await dayData(ctx, i.date ?? ctx.today) }),
  },
  {
    name: "get_history",
    description:
      "Logged data over a date range (max 92 days): training sessions, meals, health days or benchmark tests. Use for trends and questions about the past.",
    input_schema: {
      type: "object",
      required: ["kind", "from"],
      properties: { kind: { type: "string", enum: ["training", "meals", "health", "tests"] }, from: DATE, to: DATE },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const { db, userId } = ctx;
      const to: string = i.to ?? ctx.today;
      const from: string = i.from < addDays(to, -92) ? addDays(to, -92) : i.from;
      if (i.kind === "training") {
        const rows = await db
          .select()
          .from(trainingSessions)
          .where(and(eq(trainingSessions.userId, userId), gte(trainingSessions.date, from), lte(trainingSessions.date, to)))
          .orderBy(asc(trainingSessions.date));
        return { result: rows.map((s) => ({ id: s.id, date: s.date, sport: s.sport, title: s.title, duration_min: s.durationS ? Math.round(s.durationS / 60) : null, distance_km: s.distanceM ? s.distanceM / 1000 : null, rpe: s.rpe })) };
      }
      if (i.kind === "meals") {
        const rows = await db
          .select({ date: meals.date, kcal: sql<number>`sum(${meals.kcal})`, protein_g: sql<number>`sum(${meals.proteinG})`, n: sql<number>`count(*)` })
          .from(meals)
          .where(and(eq(meals.userId, userId), gte(meals.date, from), lte(meals.date, to)))
          .groupBy(meals.date)
          .orderBy(asc(meals.date));
        return { result: rows };
      }
      if (i.kind === "health") {
        const rows = await db
          .select()
          .from(healthDays)
          .where(and(eq(healthDays.userId, userId), gte(healthDays.date, from), lte(healthDays.date, to)))
          .orderBy(asc(healthDays.date));
        return { result: rows.map(({ raw: _raw, userId: _u, ...r }) => r) };
      }
      const rows = await db
        .select()
        .from(tests)
        .where(and(eq(tests.userId, userId), gte(tests.date, from), lte(tests.date, to)))
        .orderBy(asc(tests.date));
      return { result: rows.map((r) => ({ id: r.id, date: r.date, name: r.name, value: r.value, unit: r.unit, notes: r.notes })) };
    },
  },
  {
    name: "get_plan",
    description: "The active training plan: the weekly template with each day's session, priority and swap options, the benchmark tests, and the planned sessions in a date range (default the next 14 days).",
    input_schema: { type: "object", properties: { from: DATE, to: DATE }, additionalProperties: false },
    run: async (ctx, i) => {
      const [plan] = await ctx.db.select().from(plans).where(and(eq(plans.userId, ctx.userId), eq(plans.active, true))).orderBy(desc(plans.createdAt)).limit(1);
      const from: string = i.from ?? ctx.today;
      const to: string = i.to ?? addDays(from, 14);
      const sessions = await ctx.db
        .select()
        .from(plannedSessions)
        .where(and(eq(plannedSessions.userId, ctx.userId), gte(plannedSessions.date, from), lte(plannedSessions.date, to)))
        .orderBy(asc(plannedSessions.date));
      return {
        result: {
          plan: plan ? { id: plan.id, name: plan.name, starts_on: plan.startsOn, template: plan.template } : null,
          sessions: sessions.map((s) => ({ id: s.id, date: s.date, sport: s.sport, title: s.title, purpose: s.purpose, details: s.details, status: s.status })),
        },
      };
    },
  },
  {
    name: "update_planned_session",
    description:
      "Change one planned session: move it to another date, swap its content (e.g. to a swap option or an easier session after poor recovery), or set its status (done, skipped). Only the given fields change.",
    input_schema: {
      type: "object",
      required: ["session_id"],
      properties: {
        session_id: str("Planned session id from the context or get_plan"),
        date: DATE,
        sport: str("e.g. swimming, running, strength, swimrun, conditioning, rest"),
        title: str("Short name"),
        purpose: str("What the session is for, e.g. 'threshold swim' or 'test: 400 m TT'"),
        description: str("The full session: sets, reps, distances, paces, rest"),
        status: { type: "string", enum: ["planned", "done", "skipped"] },
        goal_id: str("The goal or sub-goal this session trains for (from Training priorities); every training session should have one"),
        reason: str("Why, in a few words (shown to the user), e.g. 'poor recovery'"),
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const [before] = await ctx.db.select().from(plannedSessions).where(and(eq(plannedSessions.id, i.session_id), eq(plannedSessions.userId, ctx.userId)));
      if (!before) return { result: { error: "No such planned session." } };
      const goalId = await ownGoal(ctx.db, ctx.userId, i.goal_id);
      if (goalId === undefined) return { result: { error: "No such goal." } };
      const values = {
        ...(goalId && { goalId }),
        ...(i.date && { date: i.date }),
        ...(i.sport && { sport: i.sport }),
        ...(i.title && { title: i.title }),
        ...(i.purpose && { purpose: i.purpose }),
        ...(i.description && { details: { ...(before.details as object), description: i.description, ...(i.reason && { change_reason: i.reason }) } }),
        ...(i.status && { status: i.status }),
      };
      if (!Object.keys(values).length) return { result: { error: "Nothing to change." } };
      const [after] = await ctx.db.update(plannedSessions).set(values).where(eq(plannedSessions.id, before.id)).returning();
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "update_planned_session", table: "planned_sessions", action: "update", before, after: after! });
      const what =
        i.status === "skipped" ? `Skipped · ${before.title}` :
        i.status === "done" ? `Done · ${after!.title}` :
        i.date && i.date !== before.date ? `Moved · ${after!.title} → ${i.date}` :
        `Plan changed · ${after!.title}`;
      return { result: { saved: true, session: { id: after!.id, date: after!.date, title: after!.title, status: after!.status } }, receipt: parts(what, i.reason), auditId };
    },
  },
  {
    name: "add_planned_session",
    description: "Add one session to the plan, e.g. an extra optional session or a retest.",
    input_schema: {
      type: "object",
      required: ["date", "sport", "title", "description"],
      properties: {
        date: DATE,
        sport: str("e.g. swimming, running, strength, swimrun, conditioning, rest"),
        title: str("Short name"),
        purpose: str("What it is for"),
        description: str("The full session"),
        options: { type: "array", items: { type: "string" }, maxItems: 4, description: "Alternative versions with the same purpose (option B, C...)" },
        goal_id: str("The goal or sub-goal this session trains for (from Training priorities); every training session should have one"),
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const goalId = await ownGoal(ctx.db, ctx.userId, i.goal_id);
      if (goalId === undefined) return { result: { error: "No such goal." } };
      const planId = await activePlanId(ctx);
      const [row] = await ctx.db
        .insert(plannedSessions)
        .values({ userId: ctx.userId, planId, goalId, date: i.date, sport: i.sport, title: i.title, purpose: i.purpose, details: { description: i.description }, options: i.options ?? [] })
        .returning();
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "add_planned_session", table: "planned_sessions", action: "create", before: null, after: row! });
      return { result: { saved: true, id: row!.id }, receipt: `Added to plan · ${i.title} · ${i.date}`, auditId };
    },
  },
  {
    name: "plan_week",
    description:
      "Write the planned sessions for one week (Monday to Sunday) in one go, e.g. next week's plan. With replace, sessions still marked planned that week are removed first; done or skipped ones stay. " +
      "Build it from the Training priorities: most urgent goals first, inside the current phase's focus and rough weekly hours, and from the weekly template and the user's rules (variety, progression, deload, retests). " +
      "Give every training session the goal_id it trains for. The result lists goals left without a session; fix the week if one of them matters this week.",
    input_schema: {
      type: "object",
      required: ["week_start", "sessions"],
      properties: {
        week_start: { ...DATE, description: "The Monday of the week, YYYY-MM-DD" },
        replace: { type: "boolean", description: "Remove that week's not-yet-done planned sessions first (default true)" },
        sessions: {
          type: "array",
          minItems: 1,
          maxItems: 14,
          items: {
            type: "object",
            required: ["date", "sport", "title", "description"],
            properties: {
              date: DATE,
              sport: str("e.g. swimming, running, strength, swimrun, conditioning, rest"),
              title: str("Short name"),
              purpose: str("What it is for"),
              description: str("The full session"),
              options: { type: "array", items: { type: "string" }, maxItems: 4 },
              goal_id: str("The goal or sub-goal this session trains for (from Training priorities); every training session should have one"),
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const monday = new Date(`${i.week_start}T12:00:00Z`).getUTCDay() === 1;
      if (!monday) return { result: { error: "week_start must be a Monday." } };
      const end = addDays(i.week_start, 6);
      const outside = i.sessions.filter((x: { date: string }) => x.date < i.week_start || x.date > end);
      if (outside.length) return { result: { error: `Sessions must fall between ${i.week_start} and ${end}.` } };
      for (const x of i.sessions as { goal_id?: string }[]) {
        if ((await ownGoal(ctx.db, ctx.userId, x.goal_id)) === undefined) return { result: { error: `No such goal: ${x.goal_id}` } };
      }
      const planId = await activePlanId(ctx);
      const { created, deleted } = await ctx.db.transaction(async (tx) => {
        const deleted =
          i.replace === false
            ? []
            : await tx
                .delete(plannedSessions)
                .where(and(eq(plannedSessions.userId, ctx.userId), gte(plannedSessions.date, i.week_start), lte(plannedSessions.date, end), eq(plannedSessions.status, "planned")))
                .returning();
        const created = await tx
          .insert(plannedSessions)
          .values(
            i.sessions.map((x: { date: string; sport: string; title: string; purpose?: string; description: string; options?: string[]; goal_id?: string }) => ({
              userId: ctx.userId,
              planId,
              goalId: x.goal_id ?? null,
              date: x.date,
              sport: x.sport,
              title: x.title,
              purpose: x.purpose,
              details: { description: x.description },
              options: x.options ?? [],
            })),
          )
          .returning();
        return { created, deleted };
      });
      const auditId = await recordBatch(ctx.db, { userId: ctx.userId, tool: "plan_week", table: "planned_sessions", created, deleted });
      const training = created.filter((x) => x.sport !== "rest").length;
      const missing = await uncovered(ctx.db, ctx.userId, i.week_start, end, ctx.today);
      const noGoal = created.filter((x) => x.sport !== "rest" && !x.goalId).map((x) => `${x.date} ${x.title}`);
      return {
        result: {
          saved: true,
          created: created.map((x) => ({ id: x.id, date: x.date, title: x.title })),
          replaced: deleted.length,
          ...(missing.length && { goals_without_a_session: missing }),
          ...(noGoal.length && { sessions_without_a_goal: noGoal }),
        },
        receipt: `Planned week of ${i.week_start} · ${training} ${training === 1 ? "session" : "sessions"}${deleted.length ? ` (replaced ${deleted.length})` : ""}`,
        auditId,
      };
    },
  },
  {
    name: "log_meal",
    description:
      "Log food or drink the user had. Estimate calories and macros yourself from the description when the user doesn't give them, and say they are estimates.",
    input_schema: {
      type: "object",
      required: ["description"],
      properties: {
        description: str("What was eaten, e.g. 'chicken, rice and salad'"),
        name: str("Meal name: breakfast, lunch, dinner or snack"),
        kcal: num("Calories", { minimum: 0, maximum: 10000 }),
        protein_g: num("Protein in grams", { minimum: 0, maximum: 1000 }),
        carbs_g: num("Carbohydrates in grams", { minimum: 0, maximum: 2000 }),
        fat_g: num("Fat in grams", { minimum: 0, maximum: 1000 }),
        eaten_at: str("When, as ISO 8601 date-time; omit for now", { format: "date-time" }),
        nutrition_source: {
          type: "string",
          enum: ["livsmedelsverket", "label", "estimate"],
          description: "Where the numbers came from: livsmedelsverket (from lookup_food), label (read from a package), estimate",
        },
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const eatenAt = i.eaten_at ? new Date(i.eaten_at) : new Date();
      const date = new Intl.DateTimeFormat("en-CA", { timeZone: ctx.tz }).format(eatenAt);
      const [row] = await ctx.db
        .insert(meals)
        .values({ userId: ctx.userId, eatenAt, date, name: i.name, description: i.description, kcal: i.kcal != null ? Math.round(i.kcal) : null, proteinG: i.protein_g, carbsG: i.carbs_g, fatG: i.fat_g, source: "chat", nutritionSource: i.nutrition_source ?? null })
        .returning();
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "log_meal", table: "meals", action: "create", before: null, after: row! });
      return {
        result: { logged: true, id: row!.id, date },
        receipt: parts(
          `Logged ${i.name ?? "meal"}`,
          fmt(i.kcal, "kcal"),
          i.protein_g != null && `${Math.round(i.protein_g)} g protein`,
          SOURCE_LABEL[i.nutrition_source as string],
        ),
        auditId,
      };
    },
  },
  {
    name: "lookup_food",
    description:
      "Look up foods in Livsmedelsverket's food database (Swedish Food Agency, about 2,600 foods, values per 100 g). " +
      "Use it before log_meal for ordinary foods and dishes. Send every item of the meal in one call, with grams you estimate from the description or photo. " +
      "Search with short Swedish food names, e.g. 'kycklingfilé', 'ris kokt', 'kvarg', 'havregryn'. " +
      "For each item you get up to 5 matches with values for the portion; the first is the best guess, but pick the one that fits (raw vs cooked, fat %).",
    input_schema: {
      type: "object",
      required: ["items"],
      properties: {
        items: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          items: {
            type: "object",
            required: ["query"],
            properties: { query: str("Food name to search, short, preferably Swedish"), grams: num("Portion in grams", { minimum: 1, maximum: 5000 }) },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const items = i.items as { query: string; grams?: number }[];
      if (!(await hasFoods(ctx.db))) {
        return { result: { available: false, note: "The food database hasn't been downloaded yet. Estimate the values and say they are estimates." } };
      }
      const total = { kcal: 0, protein_g: 0, carbs_g: 0, fat_g: 0 };
      let found = 0;
      const results = [];
      for (const it of items) {
        const matches = await searchFoods(ctx.db, it.query, 5);
        const grams = it.grams ?? 100;
        const shaped = matches.map((m) => ({ id: m.id, name: m.name, name_en: m.name_en, per_100g: m.per_100g, portion: forPortion(m.per_100g, grams) }));
        const best = shaped[0]?.portion;
        if (best) {
          found++;
          total.kcal += best.kcal ?? 0;
          total.protein_g += best.protein_g ?? 0;
          total.carbs_g += best.carbs_g ?? 0;
          total.fat_g += best.fat_g ?? 0;
        }
        results.push({ query: it.query, grams, matches: shaped, ...(shaped.length ? {} : { note: "No match: estimate this item yourself." }) });
      }
      const r1 = (v: number) => Math.round(v * 10) / 10;
      return {
        result: {
          items: results,
          total_of_first_matches: { kcal: Math.round(total.kcal), protein_g: r1(total.protein_g), carbs_g: r1(total.carbs_g), fat_g: r1(total.fat_g), items_found: found },
          note: "Check that each first match fits; if you choose another match, adjust the totals. Then call log_meal with nutrition_source 'livsmedelsverket'.",
        },
      };
    },
  },
  {
    name: "log_water",
    description: "Log water the user drank.",
    input_schema: { type: "object", required: ["ml"], properties: { ml: num("Millilitres", { minimum: 1, maximum: 5000 }), at: str("When, as ISO 8601 date-time; omit for now", { format: "date-time" }) }, additionalProperties: false },
    run: async (ctx, i) => {
      const at = i.at ? new Date(i.at) : new Date();
      const date = new Intl.DateTimeFormat("en-CA", { timeZone: ctx.tz }).format(at);
      const [row] = await ctx.db.insert(waterLogs).values({ userId: ctx.userId, at, date, ml: Math.round(i.ml) }).returning();
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "log_water", table: "water_logs", action: "create", before: null, after: row! });
      return { result: { logged: true }, receipt: `Logged water · ${Math.round(i.ml)} ml`, auditId };
    },
  },
  {
    name: "log_training",
    description:
      "Log a training session the user did. Include strength sets when given (one entry per set). Any sport: running, cycling, swimming, lifting, climbing, etc.",
    input_schema: {
      type: "object",
      required: ["sport"],
      properties: {
        sport: str("e.g. running, strength, cycling, swimming"),
        title: str("Short name, e.g. 'Intervals 5 x 1 km' or 'Lower body'"),
        date: DATE,
        duration_min: num("Duration in minutes", { minimum: 0, maximum: 1440 }),
        distance_km: num("Distance in km", { minimum: 0, maximum: 1000 }),
        rpe: num("Effort 1-10", { minimum: 1, maximum: 10 }),
        avg_hr: num("Average heart rate", { minimum: 20, maximum: 250 }),
        notes: str("Anything else worth remembering"),
        planned_session_id: str("The planned session this was, if any: it gets marked done"),
        sets: {
          type: "array",
          maxItems: 100,
          items: {
            type: "object",
            required: ["exercise"],
            properties: {
              exercise: str("e.g. squat"),
              reps: num("Reps", { minimum: 0, maximum: 1000 }),
              weight_kg: num("Weight in kg", { minimum: 0, maximum: 1000 }),
              warmup: { type: "boolean", description: "A warm-up set (left out of progress and targets)" },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const date = i.date ?? ctx.today;
      let logged: (typeof strengthSets.$inferSelect)[] = [];
      const row = await ctx.db.transaction(async (tx) => {
        const [s] = await tx
          .insert(trainingSessions)
          .values({
            userId: ctx.userId,
            plannedSessionId: i.planned_session_id,
            date,
            sport: i.sport,
            title: i.title,
            durationS: i.duration_min != null ? Math.round(i.duration_min * 60) : null,
            distanceM: i.distance_km != null ? i.distance_km * 1000 : null,
            rpe: i.rpe,
            avgHr: i.avg_hr != null ? Math.round(i.avg_hr) : null,
            notes: i.notes,
            source: "chat",
          })
          .returning();
        if (i.sets?.length) {
          const ids = new Map<string, string>();
          for (const x of i.sets as { exercise: string }[]) {
            const k = x.exercise.toLowerCase();
            if (!ids.has(k)) ids.set(k, (await findOrCreate(tx, ctx.userId, x.exercise)).id);
          }
          logged = await tx
            .insert(strengthSets)
            .values(
              i.sets.map((x: { exercise: string; reps?: number; weight_kg?: number; warmup?: boolean }, idx: number) => ({
                userId: ctx.userId,
                sessionId: s!.id,
                exercise: x.exercise.toLowerCase(),
                exerciseId: ids.get(x.exercise.toLowerCase()),
                setIndex: idx,
                reps: x.reps != null ? Math.round(x.reps) : null,
                weightKg: x.weight_kg,
                isWarmup: x.warmup ?? false,
              })),
            )
            .returning();
        }
        return s!;
      });
      const raised = logged.length ? await applyProgression(ctx.db, ctx.userId, logged, date) : [];
      if (i.planned_session_id) {
        await ctx.db
          .update(plannedSessions)
          .set({ status: "done" })
          .where(and(eq(plannedSessions.id, i.planned_session_id), eq(plannedSessions.userId, ctx.userId)));
      }
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "log_training", table: "training_sessions", action: "create", before: null, after: row });
      return {
        result: {
          logged: true,
          id: row.id,
          date,
          ...(raised.length && { targets_raised: raised.map((r) => `${r.exercise}: ${r.from} → ${r.to} kg (already saved; just mention it)`) }),
        },
        receipt: parts(`Logged ${i.title ?? i.sport}`, fmt(i.distance_km, "km"), fmt(i.duration_min, "min"), i.sets?.length && `${i.sets.length} sets`, i.rpe && `RPE ${i.rpe}`),
        auditId,
        extra: raised.map((r) => ({ receipt: r.receipt, auditId: r.auditId })),
      };
    },
  },
  {
    name: "log_health",
    description: "Log body and recovery data for a day: weight, sleep, resting heart rate, HRV, body fat. Only the given fields change.",
    input_schema: {
      type: "object",
      properties: {
        date: DATE,
        weight_kg: num("Body weight in kg", { minimum: 20, maximum: 400 }),
        body_fat_pct: num("Body fat %", { minimum: 1, maximum: 70 }),
        sleep_hours: num("Hours slept", { minimum: 0, maximum: 24 }),
        resting_hr: num("Resting heart rate", { minimum: 20, maximum: 200 }),
        hrv_ms: num("HRV in ms", { minimum: 1, maximum: 300 }),
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const date = i.date ?? ctx.today;
      const values = {
        ...(i.weight_kg != null && { weightKg: i.weight_kg }),
        ...(i.body_fat_pct != null && { bodyFatPct: i.body_fat_pct }),
        ...(i.sleep_hours != null && { sleepS: Math.round(i.sleep_hours * 3600) }),
        ...(i.resting_hr != null && { restingHr: Math.round(i.resting_hr) }),
        ...(i.hrv_ms != null && { hrvMs: i.hrv_ms }),
      };
      if (!Object.keys(values).length) return { result: { error: "Give at least one value." } };
      const [before] = await ctx.db.select().from(healthDays).where(and(eq(healthDays.userId, ctx.userId), eq(healthDays.date, date)));
      const [after] = await ctx.db
        .insert(healthDays)
        .values({ userId: ctx.userId, date, ...values })
        .onConflictDoUpdate({ target: [healthDays.userId, healthDays.date], set: values })
        .returning();
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "log_health", table: "health_days", action: before ? "update" : "create", before: before ?? null, after: after! });
      return {
        result: { logged: true, date },
        receipt: parts("Logged", fmt(i.weight_kg, "kg"), i.sleep_hours != null && `${i.sleep_hours} h sleep`, i.resting_hr != null && `resting HR ${i.resting_hr}`, i.hrv_ms != null && `HRV ${i.hrv_ms} ms`, fmt(i.body_fat_pct, "% fat")),
        auditId,
      };
    },
  },
  {
    name: "log_test",
    description: "Record a benchmark test or personal best that shows progress toward a goal (5 km time, 5RM squat, FTP, plank time...).",
    input_schema: {
      type: "object",
      required: ["name", "value", "unit"],
      properties: {
        name: str("Test name, consistent over time, e.g. '5 km time trial' or 'squat 5RM'"),
        value: num("Result as a number (times in seconds)"),
        unit: str("e.g. s, kg, W, reps"),
        date: DATE,
        goal_id: str("The goal this test belongs to, if any"),
        notes: str("Conditions or notes"),
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const [row] = await ctx.db
        .insert(tests)
        .values({ userId: ctx.userId, goalId: i.goal_id, date: i.date ?? ctx.today, name: i.name, value: i.value, unit: i.unit, notes: i.notes })
        .returning();
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "log_test", table: "tests", action: "create", before: null, after: row! });
      return { result: { logged: true, id: row!.id }, receipt: `Logged test · ${i.name}: ${i.value} ${i.unit}`, auditId };
    },
  },
  {
    name: "set_goal",
    description:
      "Save a goal after agreeing it with the user, or change one (give goal_id; only given fields change). Any sport. " +
      "horizon: long_term for multi-season ambitions (e.g. 'Finish a full-distance triathlon by 2028'), season for this season's goals, short_term for the next weeks. " +
      "Make it measurable with target whenever there is a number to aim for, and include the benchmark tests that show progress. " +
      "Big goals get sub-goals (parent_goal_id): the measurable things that have to be true to reach them, e.g. for 'Ötillö Utö under 2 h': swim and run benchmarks, open-water practice. Link a goal to its race with event_id.",
    input_schema: {
      type: "object",
      properties: {
        goal_id: str("Give to change an existing goal"),
        title: str("e.g. 'Run 10 km under 50 minutes'"),
        sport: str("Main sport"),
        deadline: { ...DATE, description: "Target date, YYYY-MM-DD" },
        horizon: { type: "string", enum: ["long_term", "season", "short_term"] },
        season_id: str("The season this goal belongs to"),
        parent_goal_id: str("Makes this a sub-goal of that goal: one thing that has to be true to reach it (one level deep)"),
        event_id: str("For a main goal: the race or event it is for; its date becomes the deadline unless you give one. Not for sub-goals (they take the main goal's deadline)"),
        target: {
          type: "object",
          description:
            "What makes the goal measurable; the Goals dashboard tracks it. source: test (a benchmark test by name; times in seconds with unit 's'), " +
            "weight (kg), e1rm (estimated 1RM; name = exercise), weekly_km / weekly_minutes / weekly_sessions (name = sport, or omit for all). " +
            "e.g. {source:'test', name:'5 km time trial', value:1320, unit:'s', direction:'down'} or {source:'e1rm', name:'back squat', value:140, unit:'kg', direction:'up'}. " +
            "Give baseline (and baseline_date) when the starting value isn't logged yet.",
          required: ["source", "unit", "direction"],
          properties: {
            source: { type: "string", enum: ["test", "weight", "e1rm", "weekly_km", "weekly_minutes", "weekly_sessions"] },
            name: str("Test name, exercise or sport"),
            value: num("The target number"),
            unit: str("e.g. s, kg, km, min, reps, sessions"),
            direction: { type: "string", enum: ["up", "down"], description: "down = lower is better (times, weight loss)" },
            baseline: num("Starting value"),
            baseline_date: { ...DATE, description: "When the baseline was measured" },
          },
          additionalProperties: false,
        },
        metrics: { type: "array", items: { type: "string" }, description: "Metrics to track, e.g. ['weekly km', 'easy pace']" },
        tests: { type: "array", items: { type: "string" }, description: "Benchmark tests, e.g. ['5 km time trial every 4 weeks']" },
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      if (i.target?.source === "test" && !i.target.name) return { result: { error: "A test target needs the test's name." } };
      let ev: typeof events.$inferSelect | undefined;
      if (i.parent_goal_id) {
        const [parent] = await ctx.db.select().from(goals).where(and(eq(goals.id, i.parent_goal_id), eq(goals.userId, ctx.userId)));
        if (!parent) return { result: { error: "No such parent goal." } };
        if (parent.parentId) return { result: { error: "Sub-goals go one level deep: pick the main goal as parent." } };
        if (parent.id === i.goal_id) return { result: { error: "A goal can't be its own sub-goal." } };
        if (i.goal_id && (await ctx.db.select({ id: goals.id }).from(goals).where(eq(goals.parentId, i.goal_id)).limit(1)).length)
          return { result: { error: "That goal has sub-goals of its own, so it can't become a sub-goal." } };
      }
      if (i.event_id && !i.parent_goal_id) {
        // The event belongs to the main goal; sub-goals only borrow its date (below).
        [ev] = await ctx.db.select().from(events).where(and(eq(events.id, i.event_id), eq(events.userId, ctx.userId)));
        if (!ev) return { result: { error: "No such event." } };
      }
      let parentDeadline: string | null = null;
      if (i.parent_goal_id && i.deadline === undefined) {
        const [p] = await ctx.db.select({ deadline: goals.deadline }).from(goals).where(eq(goals.id, i.parent_goal_id));
        parentDeadline = p?.deadline ?? null;
      }
      if (i.target?.source === "e1rm" && !i.target.name) return { result: { error: "An e1rm target needs the exercise name." } };
      const values = {
        ...(i.title !== undefined && { title: i.title }),
        ...(i.sport !== undefined && { sport: i.sport }),
        ...(i.deadline !== undefined && { deadline: i.deadline }),
        ...(i.horizon !== undefined && { horizon: i.horizon }),
        ...(i.season_id !== undefined && { seasonId: i.season_id }),
        ...(i.parent_goal_id !== undefined && { parentId: i.parent_goal_id || null }),
        ...(i.deadline === undefined && ev && { deadline: ev.date }),
        ...(i.deadline === undefined && parentDeadline && { deadline: parentDeadline }),
        ...(i.target !== undefined && { target: i.target }),
        ...(i.metrics !== undefined && { metrics: i.metrics }),
        ...(i.tests !== undefined && { tests: i.tests }),
      };
      if (i.goal_id) {
        const [before] = await ctx.db.select().from(goals).where(and(eq(goals.id, i.goal_id), eq(goals.userId, ctx.userId)));
        if (!before) return { result: { error: "No such goal." } };
        if (values.deadline && !i.deadline && before.deadline) delete (values as { deadline?: string }).deadline; // keep a deadline already agreed
        const [after] = await ctx.db.update(goals).set(values).where(eq(goals.id, before.id)).returning();
        const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "set_goal", table: "goals", action: "update", before, after: after! });
        if (ev) await ctx.db.update(events).set({ goalId: before.id }).where(eq(events.id, ev.id));
        return { result: { saved: true, id: before.id }, receipt: parts(`Goal updated · ${after!.title}`, ev && `for ${ev.name}`, after!.deadline && `by ${after!.deadline}`), auditId };
      }
      if (!i.title) return { result: { error: "A new goal needs a title." } };
      // A main goal due on the day of an event nobody's goal is for yet is that event's goal.
      if (!ev && !i.parent_goal_id && values.deadline) {
        [ev] = await ctx.db.select().from(events).where(and(eq(events.userId, ctx.userId), eq(events.date, values.deadline as string), isNull(events.goalId))).limit(1);
      }
      const [row] = await ctx.db
        .insert(goals)
        .values({ userId: ctx.userId, title: i.title, metrics: [], tests: [], ...values })
        .returning();
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "set_goal", table: "goals", action: "create", before: null, after: row! });
      if (ev) await ctx.db.update(events).set({ goalId: row!.id }).where(eq(events.id, ev.id));
      const label = i.parent_goal_id ? "Sub-goal saved" : i.horizon === "long_term" ? "Long-term goal saved" : "Goal saved";
      return { result: { saved: true, id: row!.id }, receipt: parts(`${label} · ${i.title}`, ev && `for ${ev.name}`, row!.deadline && `by ${row!.deadline}`), auditId };
    },
  },
  {
    name: "get_season_plan",
    description: "The long-term picture: seasons, the current phase, every phase of the current season, coming and recent events, and long-term goals.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
    run: async (ctx) => ({ result: await seasonOverview(ctx.db, ctx.userId, ctx.today) }),
  },
  {
    name: "set_season",
    description:
      "Create or change a training season (give season_id to change; only given fields change). A season is a period, often a year or half-year, " +
      "built around target events or goals, in any sport: e.g. '2027 swimrun season', 'Marathon spring', 'Powerlifting meet prep', 'Ski season 26/27'. " +
      "Plan it backwards from the A events. Add its phases with set_season_phases.",
    input_schema: {
      type: "object",
      properties: {
        season_id: str("Give to change an existing season"),
        name: str("e.g. '2027 swimrun season'"),
        sport: str("Main sport, or omit for several"),
        starts_on: { ...DATE, description: "First day, YYYY-MM-DD" },
        ends_on: { ...DATE, description: "Last day, YYYY-MM-DD" },
        focus: str("What the season is about, in a sentence"),
        notes: str("Anything else"),
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const values = {
        ...(i.name !== undefined && { name: i.name }),
        ...(i.sport !== undefined && { sport: i.sport }),
        ...(i.starts_on !== undefined && { startsOn: i.starts_on }),
        ...(i.ends_on !== undefined && { endsOn: i.ends_on }),
        ...(i.focus !== undefined && { focus: i.focus }),
        ...(i.notes !== undefined && { notes: i.notes }),
      };
      if (i.season_id) {
        const [before] = await ctx.db.select().from(seasons).where(and(eq(seasons.id, i.season_id), eq(seasons.userId, ctx.userId)));
        if (!before) return { result: { error: "No such season." } };
        const next = { ...before, ...values };
        if (next.startsOn > next.endsOn) return { result: { error: "starts_on must be before ends_on." } };
        const [after] = await ctx.db.update(seasons).set(values).where(eq(seasons.id, before.id)).returning();
        const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "set_season", table: "seasons", action: "update", before, after: after! });
        return { result: { saved: true, id: before.id }, receipt: parts(`Season updated · ${after!.name}`, `${after!.startsOn}–${after!.endsOn}`), auditId };
      }
      if (!i.name || !i.starts_on || !i.ends_on) return { result: { error: "A new season needs name, starts_on and ends_on." } };
      if (i.starts_on > i.ends_on) return { result: { error: "starts_on must be before ends_on." } };
      const [row] = await ctx.db.insert(seasons).values({ userId: ctx.userId, name: i.name, startsOn: i.starts_on, endsOn: i.ends_on, ...values }).returning();
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "set_season", table: "seasons", action: "create", before: null, after: row! });
      return { result: { saved: true, id: row!.id, next: "Add phases with set_season_phases." }, receipt: parts(`Season planned · ${i.name}`, `${i.starts_on}–${i.ends_on}`), auditId };
    },
  },
  {
    name: "set_season_phases",
    description:
      "Set all phases of a season at once (replaces its phases). Phases follow each other without gaps, e.g. base → build → peak → taper → competition → recovery, " +
      "or whatever suits the sport (a team sport might have pre-season → in-season → off-season). The A event's date falls at the end of the taper or inside a competition phase, never after it; " +
      "recovery or transition comes after the event. Weekly hours is a rough volume guide.",
    input_schema: {
      type: "object",
      required: ["season_id", "phases"],
      properties: {
        season_id: str("The season"),
        phases: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          items: {
            type: "object",
            required: ["name", "starts_on", "ends_on"],
            properties: {
              name: str("e.g. 'Base 1', 'Build', 'Race prep', 'Off-season'"),
              kind: { type: "string", enum: [...PHASE_KINDS] },
              starts_on: { ...DATE, description: "YYYY-MM-DD" },
              ends_on: { ...DATE, description: "YYYY-MM-DD" },
              focus: str("What this phase trains, e.g. 'aerobic volume, technique, general strength'"),
              weekly_hours: num("Rough training hours per week", { minimum: 0, maximum: 60 }),
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const [season] = await ctx.db.select().from(seasons).where(and(eq(seasons.id, i.season_id), eq(seasons.userId, ctx.userId)));
      if (!season) return { result: { error: "No such season." } };
      const list = (i.phases as { name: string; kind?: string; starts_on: string; ends_on: string; focus?: string; weekly_hours?: number }[])
        .slice()
        .sort((a, b) => a.starts_on.localeCompare(b.starts_on));
      for (const [n, p] of list.entries()) {
        if (p.starts_on > p.ends_on) return { result: { error: `Phase "${p.name}" ends before it starts.` } };
        if (n > 0 && p.starts_on <= list[n - 1]!.ends_on) return { result: { error: `Phase "${p.name}" overlaps "${list[n - 1]!.name}".` } };
      }
      return ctx.db.transaction(async (tx) => {
        const deleted = await tx.delete(seasonPhases).where(eq(seasonPhases.seasonId, season.id)).returning();
        const created = await tx
          .insert(seasonPhases)
          .values(list.map((p) => ({ userId: ctx.userId, seasonId: season.id, name: p.name, kind: p.kind ?? "other", startsOn: p.starts_on, endsOn: p.ends_on, focus: p.focus ?? null, weeklyHours: p.weekly_hours ?? null })))
          .returning();
        const auditId = await recordBatch(tx, { userId: ctx.userId, tool: "set_season_phases", table: "season_phases", created, deleted });
        return { result: { saved: true, phases: created.length }, receipt: parts(`Season phases set · ${season.name}`, list.map((p) => p.name).join(" → ")), auditId };
      });
    },
  },
  {
    name: "set_event",
    description:
      "Save or change an event to train towards: a race, competition, match, meet, test day, trip or camp (give event_id to change; only given fields change). " +
      "Priority A = the main target of the season, B = important, C = a tune-up or training race. After the event, save the result and set status done (or dnf/dns).",
    input_schema: {
      type: "object",
      properties: {
        event_id: str("Give to change an existing event"),
        name: str("e.g. 'Ö till ö', 'Stockholm Marathon', 'Club championships'"),
        date: { ...DATE, description: "YYYY-MM-DD" },
        sport: str("e.g. swimrun, running, powerlifting"),
        priority: { type: "string", enum: ["A", "B", "C"] },
        format: str("Distance or format, e.g. '75 km swimrun', 'half marathon', '3 lifts, -83 kg'"),
        location: str("Where"),
        target: str("What the user aims for, e.g. 'under 10 h', 'top 20', 'enjoy it'"),
        result: str("How it went, e.g. '9:42', '12th', 'DNF at 30 km'"),
        status: { type: "string", enum: ["planned", "done", "dnf", "dns", "cancelled"] },
        season_id: str("Season it belongs to"),
        goal_id: str("Goal it is part of"),
        notes: str("Anything else"),
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const values = {
        ...(i.name !== undefined && { name: i.name }),
        ...(i.date !== undefined && { date: i.date }),
        ...(i.sport !== undefined && { sport: i.sport }),
        ...(i.priority !== undefined && { priority: i.priority }),
        ...(i.format !== undefined && { format: i.format }),
        ...(i.location !== undefined && { location: i.location }),
        ...(i.target !== undefined && { target: i.target }),
        ...(i.result !== undefined && { result: i.result }),
        ...(i.status !== undefined && { status: i.status }),
        ...(i.season_id !== undefined && { seasonId: i.season_id }),
        ...(i.goal_id !== undefined && { goalId: i.goal_id }),
        ...(i.notes !== undefined && { notes: i.notes }),
      };
      if (i.event_id) {
        const [before] = await ctx.db.select().from(events).where(and(eq(events.id, i.event_id), eq(events.userId, ctx.userId)));
        if (!before) return { result: { error: "No such event." } };
        const [after] = await ctx.db.update(events).set(values).where(eq(events.id, before.id)).returning();
        const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "set_event", table: "events", action: "update", before, after: after! });
        const what = i.result ? `Result saved · ${after!.name} · ${i.result}` : `Event updated · ${after!.name}`;
        return { result: { saved: true, id: before.id }, receipt: parts(what, !i.result && after!.date), auditId };
      }
      if (!i.name || !i.date) return { result: { error: "A new event needs a name and a date." } };
      // Events inside a season's dates belong to it unless said otherwise.
      let seasonId = i.season_id;
      if (!seasonId) {
        const [s] = await ctx.db.select().from(seasons).where(and(eq(seasons.userId, ctx.userId), lte(seasons.startsOn, i.date), gte(seasons.endsOn, i.date)));
        seasonId = s?.id;
      }
      const [row] = await ctx.db.insert(events).values({ userId: ctx.userId, name: i.name, date: i.date, ...values, seasonId: seasonId ?? null }).returning();
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "set_event", table: "events", action: "create", before: null, after: row! });
      return { result: { saved: true, id: row!.id }, receipt: parts(`Event saved · ${i.name}`, i.date, `priority ${row!.priority}`), auditId };
    },
  },
  {
    name: "get_exercises",
    description: "The user's exercise library: every exercise with its current target (sets, reps, weight, rest), the next progression step and when it was last done.",
    input_schema: { type: "object", properties: { category: str("Only this category, e.g. strength, mobility, drill") }, additionalProperties: false },
    run: async (ctx, i) => {
      const rows = await ctx.db.select().from(exercises).where(and(eq(exercises.userId, ctx.userId), eq(exercises.archived, false))).orderBy(asc(exercises.name));
      const list = i.category ? rows.filter((e) => e.category === i.category) : rows;
      const targets = await currentTargets(ctx.db, list.map((e) => e.id));
      const last = await ctx.db
        .select({ id: strengthSets.exerciseId, date: sql<string>`max(${trainingSessions.date})` })
        .from(strengthSets)
        .innerJoin(trainingSessions, eq(strengthSets.sessionId, trainingSessions.id))
        .where(eq(strengthSets.userId, ctx.userId))
        .groupBy(strengthSets.exerciseId);
      const lastBy = new Map(last.map((l) => [l.id, l.date]));
      return {
        result: list.map((e) => {
          const t = targets.get(e.id);
          return { name: e.name, category: e.category, target: t ? targetText(t) : null, next: t ? nextStepText(t) : null, last_done: lastBy.get(e.id) ?? null };
        }),
      };
    },
  },
  {
    name: "get_exercise",
    description: "One exercise: cues, equipment, current target, how the target changed and why, and the user's recent sessions with every work set, best set and estimated 1RM. Look it up before recommending weights.",
    input_schema: { type: "object", required: ["name"], properties: { name: str("Exercise name or alias") }, additionalProperties: false },
    run: async (ctx, i) => {
      const e = await findExercise(ctx.db, ctx.userId, i.name);
      if (!e) return { result: { error: `No exercise called "${i.name}" in the library. Add it with save_exercise.` } };
      const targets = await ctx.db.select().from(exerciseTargets).where(eq(exerciseTargets.exerciseId, e.id)).orderBy(desc(exerciseTargets.createdAt)).limit(6);
      const h = await exerciseHistory(ctx.db, ctx.userId, e.id);
      return {
        result: {
          name: e.name,
          aliases: e.aliases,
          category: e.category,
          equipment: e.equipment,
          focus: e.focus,
          cues: e.cues,
          garmin_name: e.garminName,
          target: targets[0] ? { text: targetText(targets[0]), next: nextStepText(targets[0]), reason: targets[0].reason } : null,
          target_history: targets.slice(1).map((t) => `${t.createdAt.toISOString().slice(0, 10)}: ${targetText(t)} (${t.reason ?? t.setBy})`),
          best_set: h.best,
          recent_sessions: h.sessions.slice(0, 5).map((s) => `${s.date}: ${s.sets.map((x) => `${x.reps ?? "?"}${x.kg ? `×${x.kg} kg` : ""}`).join(", ")}`),
          e1rm_trend: h.e1rm.slice(-6),
        },
      };
    },
  },
  {
    name: "save_exercise",
    description:
      "Add an exercise to the library, or change one (only given fields change). Any sport: lifts, drills, mobility, plyometrics, swim or run drills. " +
      "Add it when you recommend a new exercise, with short how-to cues; then give it a target with set_exercise_target.",
    input_schema: {
      type: "object",
      required: ["name"],
      properties: {
        name: str("The exercise's name, e.g. 'Romanian deadlift'"),
        new_name: str("Rename it to this"),
        aliases: { type: "array", items: { type: "string" }, maxItems: 10, description: "Other names, e.g. ['RDL']" },
        category: { type: "string", enum: ["strength", "power", "mobility", "core", "drill", "conditioning", "other"] },
        equipment: str("e.g. barbell, dumbbells, kettlebell, bodyweight, cable"),
        focus: str("Muscles or purpose, e.g. 'hamstrings, glutes'"),
        cues: str("2 to 4 short technique cues"),
        garmin_name: str("The matching exercise in Garmin's catalogue, for watch workouts"),
        notes: str("Anything else, e.g. 'left knee: keep range pain-free'"),
        archived: { type: "boolean", description: "true to hide it from the library" },
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const values = {
        ...(i.new_name && { name: i.new_name, key: exKey(i.new_name) }),
        ...(i.aliases && { aliases: i.aliases.map(exKey) }),
        ...(i.category && { category: i.category }),
        ...(i.equipment !== undefined && { equipment: i.equipment }),
        ...(i.focus !== undefined && { focus: i.focus }),
        ...(i.cues !== undefined && { cues: i.cues }),
        ...(i.garmin_name !== undefined && { garminName: i.garmin_name }),
        ...(i.notes !== undefined && { notes: i.notes }),
        ...(i.archived !== undefined && { archived: i.archived }),
      };
      const before = await findExercise(ctx.db, ctx.userId, i.name);
      if (before) {
        const [after] = await ctx.db.update(exercises).set(values).where(eq(exercises.id, before.id)).returning();
        const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "save_exercise", table: "exercises", action: "update", before, after: after! });
        return { result: { saved: true, name: after!.name }, receipt: `Exercise updated · ${after!.name}`, auditId };
      }
      const name = (i.new_name ?? i.name).trim();
      const [row] = await ctx.db.insert(exercises).values({ userId: ctx.userId, name: name.charAt(0).toUpperCase() + name.slice(1), key: exKey(name), aliases: [], ...values }).returning();
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "save_exercise", table: "exercises", action: "create", before: null, after: row! });
      return { result: { saved: true, name: row!.name, next: "Give it a target with set_exercise_target." }, receipt: `Exercise added · ${row!.name}`, auditId };
    },
  },
  {
    name: "set_exercise_target",
    description:
      "Set what you recommend for an exercise: sets, reps (or a range), weight, time or distance, rest, and how it progresses. Base the weight on get_exercise history. " +
      "With step_kg set, the app raises the weight by itself once every set reaches the top of the rep range (the user gets a receipt with Undo). Say why in reason.",
    input_schema: {
      type: "object",
      required: ["exercise", "reason"],
      properties: {
        exercise: str("Exercise name (added to the library if new)"),
        sets: num("Number of work sets", { minimum: 1, maximum: 20 }),
        reps: num("Reps per set", { minimum: 1, maximum: 200 }),
        reps_min: num("Bottom of a rep range", { minimum: 1, maximum: 200 }),
        reps_max: num("Top of a rep range", { minimum: 1, maximum: 200 }),
        weight_kg: num("Weight in kg (total, or per dumbbell with load 'per hand')", { minimum: 0, maximum: 1000 }),
        duration_s: num("Time per set in seconds, for holds and timed work", { minimum: 1, maximum: 7200 }),
        distance_m: num("Distance per set in metres, for carries, sleds, drills", { minimum: 1, maximum: 100000 }),
        load: str("Anything else about the load: 'bodyweight', 'RPE 8', 'per hand', 'band: red'"),
        rest_s: num("Rest between sets in seconds", { minimum: 0, maximum: 1800 }),
        step_kg: num("Raise the weight by this much when every set reaches the top of the range; omit for no automatic raise", { minimum: 0.5, maximum: 20 }),
        progression: str("The rule in words when it isn't a weight step, e.g. 'add a rep each week, then weight at 12'"),
        reason: str("Why, in a few words: 'hit 4×6 at 100 kg', 'new exercise, start light', 'deload week'"),
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const ex = await findOrCreate(ctx.db, ctx.userId, i.exercise);
      const repsMin = i.reps_min ?? i.reps ?? null;
      const repsMax = i.reps_max ?? i.reps ?? repsMin;
      if (repsMin != null && repsMax != null && repsMin > repsMax) return { result: { error: "reps_min is above reps_max." } };
      const [row] = await ctx.db
        .insert(exerciseTargets)
        .values({
          userId: ctx.userId,
          exerciseId: ex.id,
          sets: i.sets ?? null,
          repsMin,
          repsMax,
          weightKg: i.weight_kg ?? null,
          durationS: i.duration_s != null ? Math.round(i.duration_s) : null,
          distanceM: i.distance_m ?? null,
          load: i.load ?? null,
          restS: i.rest_s != null ? Math.round(i.rest_s) : null,
          stepKg: i.step_kg ?? null,
          progression: i.progression ?? null,
          reason: i.reason,
          setBy: "coach",
        })
        .returning();
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "set_exercise_target", table: "exercise_targets", action: "create", before: null, after: row! });
      return { result: { saved: true, target: targetText(row!), next: nextStepText(row!) }, receipt: parts(`Target · ${ex.name}`, targetText(row!)), auditId };
    },
  },
  {
    name: "get_friends",
    description: "The user's friends on this server, what each shares, and whether they allow joint workouts.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
    run: async (ctx) => {
      const o = await friendsOverview(ctx.db, ctx.userId);
      return { result: { friends: o.friends.map((f) => ({ id: f.id, name: f.name, shares: f.shares })), pending_requests: o.incoming.map((r) => r.name) } };
    },
  },
  {
    name: "get_friend_for_joint",
    description:
      "What you need to build a session the user and a friend do together: the friend's goals by need, phase, next A event, exercise targets and last 14 days of training. " +
      "Only works for friends who allow joint workouts. Use it only to build a joint session; don't repeat their data to the user beyond what the session needs.",
    input_schema: { type: "object", required: ["friend"], properties: { friend: str("The friend's name or id") }, additionalProperties: false },
    run: async (ctx, i) => {
      const f = await findFriend(ctx, i.friend);
      if ("error" in f) return { result: f };
      const data = await jointData(ctx.db, f.id, ctx.today);
      if (!data) return { result: { error: `${f.name} doesn't allow joint workouts. They can switch it on in Settings → People.` } };
      return { result: data };
    },
  },
  {
    name: "propose_joint_session",
    description:
      "Propose a session the user and a friend do together. One shared outline (what you do side by side), plus each person's own version: their weights, paces and volume from their own targets and goals. " +
      "The friend gets it in their chat and accepts or declines; on accept it lands in both plans. Agree the day and the idea with the user first. Build it from get_friend_for_joint and the user's own priorities.",
    input_schema: {
      type: "object",
      required: ["friend", "date", "sport", "title", "plan"],
      properties: {
        friend: str("The friend's name or id"),
        date: { ...DATE, description: "YYYY-MM-DD" },
        sport: str("e.g. strength, swimming, running, swimrun"),
        title: str("Short name, e.g. 'Open-water swim + run'"),
        plan: str("The shared outline: warm-up, main set, cool-down, done together"),
        for_user: str("The user's own version: weights, paces, reps for them"),
        for_friend: str("The friend's own version: weights, paces, reps for them"),
        user_goal_id: str("The user's goal or sub-goal this serves"),
        friend_goal_id: str("The friend's goal or sub-goal this serves (from get_friend_for_joint)"),
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const f = await findFriend(ctx, i.friend);
      if ("error" in f) return { result: f };
      if (!(await sharingOf(ctx.db, f.id)).joint) return { result: { error: `${f.name} doesn't allow joint workouts.` } };
      if (i.date < ctx.today) return { result: { error: "Pick today or a later date." } };
      const myGoal = await ownGoal(ctx.db, ctx.userId, i.user_goal_id);
      const theirGoal = await ownGoal(ctx.db, f.id, i.friend_goal_id);
      if (myGoal === undefined || theirGoal === undefined) return { result: { error: "No such goal for that person." } };
      const j = await proposeJoint(ctx.db, ctx.userId, {
        toId: f.id,
        date: i.date,
        sport: i.sport,
        title: i.title,
        plan: i.plan,
        fromDetails: i.for_user ?? null,
        toDetails: i.for_friend ?? null,
        fromGoalId: myGoal,
        toGoalId: theirGoal,
      } as Parameters<typeof proposeJoint>[2]);
      return { result: { proposed: true, id: j.id, note: `Sent to ${f.name}; it lands in both plans when they accept.` }, receipt: `Invited ${f.name} · ${i.title} · ${i.date}` };
    },
  },
  {
    name: "get_week_summary",
    description:
      "Computed numbers for one week (Monday to Sunday): training by sport against the plan and last week, strength volume, tests, food and water against targets, " +
      "recovery averages against last week, weight change. Use it for weekly reviews and 'how was my week' questions.",
    input_schema: {
      type: "object",
      properties: { week_start: { ...DATE, description: "Monday of the week, YYYY-MM-DD; omit for this week" } },
      additionalProperties: false,
    },
    run: async (ctx, i) => ({ result: await weekSummary(ctx.db, ctx.userId, i.week_start ?? mondayOf(ctx.today)) }),
  },
  {
    name: "update_goal_status",
    description: "Mark a goal as achieved or dropped (or active again).",
    input_schema: {
      type: "object",
      required: ["goal_id", "status"],
      properties: { goal_id: str("Goal id from the context"), status: { type: "string", enum: ["active", "achieved", "dropped"] } },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const [before] = await ctx.db.select().from(goals).where(and(eq(goals.id, i.goal_id), eq(goals.userId, ctx.userId)));
      if (!before) return { result: { error: "No such goal." } };
      const [after] = await ctx.db.update(goals).set({ status: i.status }).where(eq(goals.id, before.id)).returning();
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "update_goal_status", table: "goals", action: "update", before, after: after! });
      return { result: { saved: true }, receipt: `Goal ${i.status} · ${before.title}`, auditId };
    },
  },
  {
    name: "update_profile",
    description: "Save facts about the user: birth year, sex, height, sports, equipment, days they can train. Only given fields change.",
    input_schema: {
      type: "object",
      properties: {
        birth_year: num("e.g. 1990", { minimum: 1900, maximum: 2030 }),
        sex: str("As the user describes it"),
        height_cm: num("Height in cm", { minimum: 50, maximum: 260 }),
        sports: { type: "array", items: { type: "string" } },
        equipment: { type: "array", items: { type: "string" } },
        available_days: { type: "array", items: { type: "integer", minimum: 1, maximum: 7 }, description: "ISO weekdays 1=Mon..7=Sun" },
        notes: str("Other background"),
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const values = {
        ...(i.birth_year != null && { birthYear: Math.round(i.birth_year) }),
        ...(i.sex != null && { sex: i.sex }),
        ...(i.height_cm != null && { heightCm: i.height_cm }),
        ...(i.sports && { sports: i.sports }),
        ...(i.equipment && { equipment: i.equipment }),
        ...(i.available_days && { availableDays: i.available_days }),
        ...(i.notes != null && { notes: i.notes }),
      };
      if (!Object.keys(values).length) return { result: { error: "Give at least one field." } };
      const [before] = await ctx.db.select().from(profiles).where(eq(profiles.userId, ctx.userId));
      const [after] = await ctx.db
        .insert(profiles)
        .values({ userId: ctx.userId, ...values })
        .onConflictDoUpdate({ target: profiles.userId, set: values })
        .returning();
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "update_profile", table: "profiles", action: before ? "update" : "create", before: before ?? null, after: after! });
      return { result: { saved: true }, receipt: "Profile updated", auditId };
    },
  },
  {
    name: "set_nutrition_targets",
    description: "Set daily nutrition targets from the user's goal, from today on.",
    input_schema: {
      type: "object",
      properties: {
        kcal: num("Calories per day", { minimum: 500, maximum: 10000 }),
        protein_g: num("Protein g per day", { minimum: 0, maximum: 1000 }),
        carbs_g: num("Carbs g per day", { minimum: 0, maximum: 2000 }),
        fat_g: num("Fat g per day", { minimum: 0, maximum: 1000 }),
        water_ml: num("Water ml per day", { minimum: 0, maximum: 10000 }),
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const values = { kcal: i.kcal != null ? Math.round(i.kcal) : null, proteinG: i.protein_g != null ? Math.round(i.protein_g) : null, carbsG: i.carbs_g != null ? Math.round(i.carbs_g) : null, fatG: i.fat_g != null ? Math.round(i.fat_g) : null, waterMl: i.water_ml != null ? Math.round(i.water_ml) : null };
      const [before] = await ctx.db.select().from(nutritionTargets).where(and(eq(nutritionTargets.userId, ctx.userId), eq(nutritionTargets.validFrom, ctx.today)));
      const [after] = await ctx.db
        .insert(nutritionTargets)
        .values({ userId: ctx.userId, validFrom: ctx.today, ...values })
        .onConflictDoUpdate({ target: [nutritionTargets.userId, nutritionTargets.validFrom], set: values })
        .returning();
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "set_nutrition_targets", table: "nutrition_targets", action: before ? "update" : "create", before: before ?? null, after: after! });
      return { result: { saved: true }, receipt: parts("Targets set", fmt(i.kcal, "kcal"), i.protein_g != null && `${Math.round(i.protein_g)} g protein`), auditId };
    },
  },
  {
    name: "remember",
    description:
      "Save a lasting fact the logs can't hold, so you know it in every future chat: an injury, a preference, schedule limits, equipment at home. Not for things already logged.",
    input_schema: {
      type: "object",
      required: ["content"],
      properties: {
        content: str("The fact, short and specific, e.g. 'Left knee hurts on deep squats'", { maxLength: 500 }),
        category: { type: "string", enum: ["health", "preference", "schedule", "equipment", "other"] },
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const [row] = await ctx.db.insert(memories).values({ userId: ctx.userId, content: i.content, category: i.category ?? "other" }).returning();
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "remember", table: "memories", action: "create", before: null, after: row! });
      return { result: { saved: true, id: row!.id }, receipt: `Remembered · ${i.content}`, auditId };
    },
  },
  {
    name: "forget",
    description: "Stop using a saved fact (it is outdated or wrong).",
    input_schema: { type: "object", required: ["memory_id"], properties: { memory_id: str("Memory id from the context") }, additionalProperties: false },
    run: async (ctx, i) => {
      const [before] = await ctx.db.select().from(memories).where(and(eq(memories.id, i.memory_id), eq(memories.userId, ctx.userId)));
      if (!before) return { result: { error: "No such memory." } };
      const [after] = await ctx.db.update(memories).set({ active: false }).where(eq(memories.id, before.id)).returning();
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "forget", table: "memories", action: "update", before, after: after! });
      return { result: { saved: true }, receipt: `Forgot · ${before.content}`, auditId };
    },
  },
  {
    name: "set_reminder",
    description:
      "Create or change when the coach checks in. kind followup_am / followup_pm are the morning plan and evening check-in, weekly_review is the weekly review (days [7] = Sundays); there is one of each and setting one replaces it. kind custom is any other reminder.",
    input_schema: {
      type: "object",
      required: ["kind", "label"],
      properties: {
        kind: { type: "string", enum: ["followup_am", "followup_pm", "weekly_review", "custom"] },
        label: str("What it's for, e.g. 'Evening check-in' or 'Stretch after runs'"),
        time_of_day: str("Local time HH:MM; omit for event-based reminders", { pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" }),
        days: { type: "array", items: { type: "integer", minimum: 1, maximum: 7 }, description: "ISO weekdays; omit for every day" },
        trigger: { type: "string", enum: ["after_activity"], description: "For reminders tied to an event instead of a time" },
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      if (!i.time_of_day && !i.trigger) return { result: { error: "Give a time_of_day or a trigger." } };
      const values = { label: i.label, timeOfDay: i.time_of_day ?? null, days: i.days ?? [], trigger: i.trigger ?? null, enabled: true };
      if (i.kind !== "custom") {
        const [before] = await ctx.db.select().from(reminders).where(and(eq(reminders.userId, ctx.userId), eq(reminders.kind, i.kind)));
        if (before) {
          const [after] = await ctx.db.update(reminders).set(values).where(eq(reminders.id, before.id)).returning();
          const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "set_reminder", table: "reminders", action: "update", before, after: after! });
          return { result: { saved: true, id: before.id }, receipt: parts(`${i.label} moved`, i.time_of_day && `to ${i.time_of_day}`), auditId };
        }
      }
      const [row] = await ctx.db.insert(reminders).values({ userId: ctx.userId, kind: i.kind, ...values }).returning();
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "set_reminder", table: "reminders", action: "create", before: null, after: row! });
      return { result: { saved: true, id: row!.id }, receipt: parts(`Reminder set · ${i.label}`, i.time_of_day ?? (i.trigger === "after_activity" && "after each activity")), auditId };
    },
  },
  {
    name: "delete_reminder",
    description: "Remove a reminder.",
    input_schema: { type: "object", required: ["reminder_id"], properties: { reminder_id: str("Reminder id from the context") }, additionalProperties: false },
    run: async (ctx, i) => {
      const [before] = await ctx.db.select().from(reminders).where(and(eq(reminders.id, i.reminder_id), eq(reminders.userId, ctx.userId)));
      if (!before) return { result: { error: "No such reminder." } };
      await ctx.db.delete(reminders).where(eq(reminders.id, before.id));
      const auditId = await recordWrite(ctx.db, { userId: ctx.userId, tool: "delete_reminder", table: "reminders", action: "delete", before, after: null });
      return { result: { deleted: true }, receipt: `Reminder removed · ${before.label}`, auditId };
    },
  },
  {
    name: "sync_garmin",
    description: "Pull the latest recovery data and workouts from Garmin now, e.g. when the user says they just finished a workout. Happens on its own every 30 minutes too.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
    run: async (ctx) => {
      try {
        const r = await runGarminSync(ctx.userId, { days: 2, activityDays: 3 });
        return { result: { synced: true, days: r.days, new_workouts: r.newSessions, matched_existing: r.matched } };
      } catch (e) {
        return { result: { error: `Garmin sync failed: ${(e as Error).message}` } };
      }
    },
  },
  {
    name: "prepare_watch_workout",
    description:
      "Turn a planned session into a structured Garmin workout for the user's watch: steps with durations or distances and pace, heart-rate or power targets; strength as exercises with sets, reps and weight. " +
      "It is only prepared: the user gets a 'Send to watch' button and nothing reaches the watch until they tap it. Use plain gym names for exercises ('back squat', 'pull-ups'); " +
      "the result lists any exercise Garmin calls something else. Swim sets use distance_m and pace_per_100m; runs pace_per_km ('4:50') or hr_zone (1-5).",
    input_schema: {
      type: "object",
      required: ["planned_session_id", "name", "sport", "steps"],
      properties: {
        planned_session_id: str("The planned session this workout is for"),
        name: str("Short workout name shown on the watch", { maxLength: 60 }),
        sport: { type: "string", enum: ["running", "cycling", "swimming", "strength", "cardio", "hiit", "mobility", "yoga"] },
        description: str("Optional notes shown in Garmin Connect"),
        pool_length_m: num("Pool length for swims (default 25)", { minimum: 10, maximum: 100 }),
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 40,
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["warmup", "interval", "recovery", "rest", "cooldown", "other"] },
              time_s: num("Duration in seconds", { minimum: 1, maximum: 36000 }),
              distance_m: num("Distance in metres", { minimum: 1, maximum: 100000 }),
              pace_per_km: { type: "array", items: { type: "string", pattern: "^\\d{1,2}:\\d{2}$" }, minItems: 1, maxItems: 2, description: "Running pace range, fast to slow, e.g. ['4:40','4:50']" },
              pace_per_100m: { type: "array", items: { type: "string", pattern: "^\\d{1,2}:\\d{2}$" }, minItems: 1, maxItems: 2, description: "Swim pace range per 100 m" },
              hr_zone: { type: "integer", minimum: 1, maximum: 5 },
              hr_bpm: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
              power_w: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
              note: str("Short note for the step", { maxLength: 100 }),
              exercise: str("Strength: plain exercise name"),
              sets: { type: "integer", minimum: 1, maximum: 20 },
              reps: { type: "integer", minimum: 1, maximum: 100 },
              weight_kg: num("Strength: load in kg", { minimum: 0, maximum: 500 }),
              rest_s: num("Strength: rest between sets in seconds", { minimum: 0, maximum: 900 }),
              repeat: { type: "integer", minimum: 2, maximum: 50, description: "Make this a repeat group of `steps`" },
              steps: { type: "array", maxItems: 10, items: { type: "object" }, description: "Steps inside a repeat (same fields, no nested repeats)" },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const [acct] = await ctx.db.select({ u: garminAccounts.userId }).from(garminAccounts).where(eq(garminAccounts.userId, ctx.userId));
      if (!acct) return { result: { error: "Garmin isn't connected; the user can connect it in Settings." } };
      const { planned_session_id, ...spec } = i;
      try {
        const { session, watch } = await prepareWatchWorkout(garminDeps(), ctx.userId, planned_session_id, spec);
        const min = Math.round(watch.estimated_s / 60);
        return {
          result: { prepared: true, planned_session_id, estimated_min: min, renamed_exercises: watch.warnings, note: "The user taps 'Send to watch' to send it." },
          receipt: parts(`Ready for your watch · ${spec.name}`, session.date, min > 0 && `~${min} min`),
        };
      } catch (e) {
        const code = (e as { code?: string }).code ?? (e as Error).message;
        return { result: { error: code === "unknown_exercise" ? "Garmin has no exercise by one of those names; use a more common name." : `Couldn't prepare it: ${code}` } };
      }
    },
  },
  {
    name: "search_history",
    description: "Search older chat messages by words, for things said earlier that aren't in the logs or the recent chat.",
    input_schema: {
      type: "object",
      required: ["query"],
      properties: { query: str("Words to look for"), limit: { type: "integer", minimum: 1, maximum: 20 } },
      additionalProperties: false,
    },
    run: async (ctx, i) => {
      const rows = await ctx.db
        .select({ at: messages.createdAt, role: messages.role, content: messages.content, receipt: messages.receipt })
        .from(messages)
        .where(and(eq(messages.userId, ctx.userId), sql`${messages.search} @@ websearch_to_tsquery('simple', ${i.query})`))
        .orderBy(desc(messages.createdAt))
        .limit(i.limit ?? 10);
      return { result: rows.map((r) => ({ at: r.at, role: r.role, text: r.receipt ?? r.content.slice(0, 500) })) };
    },
  },
];

const ajv = new Ajv({ allErrors: false, strict: false, validateFormats: false });
const validators = new Map<string, ValidateFunction>(TOOLS.map((t) => [t.name, ajv.compile(t.input_schema)]));

/** Validate and run one tool call. Errors go back to the AI as text, never thrown. */
export async function runTool(ctx: ToolContext, name: string, input: unknown): Promise<ToolOutcome & { isError?: boolean }> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { result: { error: `Unknown tool ${name}` }, isError: true };
  const validate = validators.get(name)!;
  if (!validate(input)) return { result: { error: `Invalid input: ${ajv.errorsText(validate.errors)}` }, isError: true };
  try {
    const out = await tool.run(ctx, input);
    const err = (out.result as { error?: string })?.error;
    return err ? { ...out, isError: true } : out;
  } catch (e) {
    return { result: { error: `Tool failed: ${(e as Error).message}` }, isError: true };
  }
}
