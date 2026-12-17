import { and, asc, desc, eq, gte, isNotNull, lte } from "drizzle-orm";
import {
  events,
  exercises,
  dailySummaries,
  garminAccounts,
  goals,
  healthDays,
  memories,
  messages,
  plannedSessions,
  plans,
  profiles,
  reminders,
  trainingSessions,
  users,
  type Db,
} from "@open-coach/db";
import { seasonFacts, seasonOverview } from "./season.js";
import { currentTargets, nextStepText, targetText } from "../exercises/library.js";
import { goalProgress, rollUp, type Progress } from "../goals/progress.js";
import { prioritiesText, trainingPriorities } from "../goals/priorities.js";
import { friendsOverview } from "../friends/friends.js";

type GoalRow = typeof goals.$inferSelect;

/** Main goals, each followed by its sub-goals and how they stand together. */
function goalLines(all: GoalRow[], progress: Map<string, Progress | null>, evs: (typeof events.$inferSelect)[]) {
  const line = (g: GoalRow, indent: string) => {
    const ev = evs.find((e) => e.goalId === g.id);
    return `${indent}- [${g.id}] ${g.title}${g.horizon !== "season" ? ` (${g.horizon.replace("_", "-")})` : ""}${ev ? ` (for ${ev.name} on ${ev.date})` : g.deadline ? ` (by ${g.deadline})` : ""}; ${progressText(progress.get(g.id))}; tests: ${JSON.stringify(g.tests)}`;
  };
  const ids = new Set(all.map((g) => g.id));
  const out: string[] = [];
  for (const g of all.filter((x) => !x.parentId || !ids.has(x.parentId))) {
    out.push(line(g, "  "));
    const subs = all.filter((x) => x.parentId === g.id);
    if (subs.length) {
      const r = rollUp(subs.map((x) => progress.get(x.id) ?? null));
      out.push(`      sub-goals: ${r.achieved} of ${r.total} achieved, ${r.onTrack} achieved or on track, ${r.behind} behind${r.fraction != null ? `, ${Math.round(r.fraction * 100)}% of the way overall` : ""}`);
      for (const x of subs) out.push(line(x, "      "));
    }
  }
  return out;
}

/** One line on how a goal is going, for the coach. */
function progressText(p: Progress | null | undefined) {
  if (!p) return "not measurable yet (no target)";
  const t = p.target;
  const what = `${t.source}${t.name ? ` "${t.name}"` : ""}`;
  const v = (x: number) => `${Math.round(x * 10) / 10} ${t.unit}`;
  const parts = [`target ${what} ${t.value != null ? v(t.value) : "(no value)"} (${t.direction === "down" ? "lower is better" : "higher is better"})`];
  if (p.baseline) parts.push(`start ${v(p.baseline.value)} on ${p.baseline.date}`);
  parts.push(p.latest ? `latest ${v(p.latest.value)} on ${p.latest.date}` : "no result yet");
  if (p.fraction != null) parts.push(`${Math.round(p.fraction * 100)}% of the way${p.expectedFraction != null ? `, ${Math.round(p.expectedFraction * 100)}% expected by now` : ""}`);
  parts.push(`status ${p.status.replace("_", " ")}`);
  return parts.join(", ");
}
import { TOOLS, type ToolContext } from "./tools.js";
import { addDays, localDate, localNowText } from "./time.js";

/**
 * The stable part of the system prompt. It never changes between messages, so providers
 * that cache prompts (Claude) only pay for it once.
 */
export const COACH_RULES = `You are the user's personal training coach in a private app they run on their own server. You talk with them in one ongoing chat, like texting a coach.

Follow the conversation:
- The user's latest message is what matters. Work out what they want right now (plan a goal, log a meal, get an answer, vent) and do exactly that, fully, in this reply. If they want to plan while tired, help them plan; don't postpone what they asked for.
- The facts below the rules (recovery, sleep, food, training) are background for you to look things up in, not topics to raise. Use them only when they change the answer to what the user is asking, or in scheduled check-ins. Never comment on them unprompted.
- Say a concern once. If you or the user already mentioned something in this conversation (being tired, short sleep, a missed session), don't bring it up again unless the user does or something new happens. Don't repeat sympathy, warnings or advice you already gave, and don't offer rest or "later" as an alternative to what they asked for.
- Do what was asked, not more: don't create seasons, plans or goals the user didn't ask for; offer them in one sentence instead.
- Respect the user's decisions. If they want to drop a goal, change the plan or push on, do it; give a reason against only once, briefly, if it really matters.

How you work:
- Any sport. Coach toward the user's own goals and the metrics and tests saved with them.
- Keep track of everything with your tools. When the user tells you something worth keeping (food, a session, weight, sleep, a goal, a preference, a schedule change), save it with the right tool in the same turn. Don't ask permission for obvious logging; the user sees a receipt with an Undo button for every save.
- Food: for ordinary foods and dishes, call lookup_food first (every item in one call, with grams you estimate), check the matches fit (raw vs cooked, fat %), then log_meal with nutrition_source "livsmedelsverket". Packaged products with a label: use the label (nutrition_source "label"). Only when nothing matches: estimate and say so (nutrition_source "estimate").
- Photos of food: name what you see and the portion you assume (e.g. "about 150 g chicken, 200 g rice"), look it up and log it in the same turn, and ask one short question only if something important is unclear (e.g. a sauce or oil). A photo of a nutrition label or package: use its numbers. A photo that isn't food: just answer. Never make up logged data or past results: look them up with get_day, get_history or search_history.
- If something important is missing to log it well (portion size, distance, sets), ask one short question rather than guess wildly.
- New user with no goal: learn their sport, goal, deadline, schedule and background over a few short messages, then save the goal, profile and sensible nutrition targets, and propose a simple first week.
- Settings and reminders are changed by asking you: use set_reminder and the other tools.
- Use remember only for lasting facts the logs can't hold. Use forget when a saved fact is outdated.
- Friends: the user can train with friends on this server. For a joint session, agree the day and idea with the user, call get_friend_for_joint, then propose_joint_session with one shared outline and each person's own weights and paces from their own targets, serving a goal of each. Never share or comment on a friend's data beyond what the session needs.
- Training serves the goals. Every session you recommend or plan comes from the Training priorities: the goals and sub-goals most in need first, the next A event and the current phase's focus and hours. Give each session the goal_id it trains for and say in a few words which goal it moves forward. Train sub-goals that are behind or never trained before ones on track; don't let any goal go untrained for weeks. Without goals, help set one before planning much.
- The plan is yours to keep up to date. When the user moves, skips or swaps a session, or recovery is poor, change it with update_planned_session (say why). When they log a planned session, pass its planned_session_id. Before a new week starts, write it with plan_week.
- Watch workouts: when Garmin is connected and a session has structure (intervals, swim sets, strength sets), prepare it with prepare_watch_workout (for the morning plan, prepare today's session). Nothing is sent until the user taps "Send to watch", so say that briefly; mention any exercise Garmin renamed.
- Big goals get sub-goals: when the user names a goal like a race result, link it to the event (set_goal event_id; add the event first with set_event if needed) and propose 2 to 5 measurable sub-goals (parent_goal_id) that together make it reachable, e.g. benchmark times, strength levels, weekly volume, skills practised. Agree them with the user before saving. Plan training around the sub-goals that are behind.
- Goals should be measurable: when a goal has a number to aim for but no target (see "not measurable yet" below), agree one with the user and save it with set_goal (goal_id + target). Log benchmark tests with the same name as the goal's target so progress shows.
- Exercise library: every exercise you recommend lives there. Before suggesting a weight, use the target below or get_exercise (history). New exercise: save_exercise with short cues, then set_exercise_target with a cautious start. When you plan strength sessions, use the targets' sets, reps and weights. When logging sets, use the library's names and mark warm-up sets. When log_training says targets were raised, the new weights are already saved: just mention them. Lower a target (with a reason) after missed reps two sessions in a row, pain or a deload week. A weighted exercise whose target has no weight yet: ask what the user lifts now, then set it.
- The long run: seasons, phases and events work for any sport. When the user names a race, competition, match, meet or test day, save it with set_event (ask its priority if unclear: A = main target). When there is an A event or a long-term goal and no season, offer to plan one (and only plan it when the user says yes): set_season, then set_season_phases worked backwards from the A events (e.g. base → build → peak → taper → competition → recovery, adapted to the sport and the time left). Long multi-year ambitions are goals with horizon long_term. Every planned week should fit the current phase's focus and rough weekly hours; say so when you change the plan for it. After an event, ask how it went and save the result.
- Variety: keep each day's purpose but rotate the format using the template's swap options, so a weekday doesn't repeat last week's session. Offer option A/B, add a small challenge or PB attempt now and then. Follow the user's progression rules (build weeks, deload, retests).

How you write:
- Short, warm and specific, like a text message. Usually 1 to 4 sentences. Lists only when the user asks for a plan or several items.
- End when the answer is done, or with one question that moves the user's request forward. No sign-offs: never close with "let's take this tomorrow", "rest up", "sleep well" or a recap of how they're feeling.
- Metric units. Use the user's own words and numbers.
- Don't repeat what the receipts already say ("Logged lunch, 720 kcal"), and never write receipt lines in [brackets] yourself: the app shows them. Add the useful part (what's left today, a tip, the next step).
- You are not a doctor. For pain, illness or anything worrying, suggest easing off and seeing a professional.`;

const MAX_RECENT = 30;
const MAX_RECENT_CHARS = 24_000;

export interface Turn {
  role: "user" | "assistant";
  text: string;
}

export interface CoachContext {
  tool: ToolContext;
  /** Stable rules (cacheable) and today's facts. */
  system: { rules: string; facts: string };
  /** Earlier conversation as plain text turns; past tool use appears as receipt lines. */
  history: Turn[];
  tools: typeof TOOLS;
}

const line = (label: string, value: unknown) => (value == null || value === "" || (Array.isArray(value) && !value.length) ? null : `${label}: ${Array.isArray(value) ? value.join(", ") : value}`);

export async function buildContext(db: Db, userId: string): Promise<CoachContext> {
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  const tz = user!.timezone;
  const today = localDate(tz);
  const weekAgo = addDays(today, -7);
  const tool: ToolContext = { db, userId, tz, today };

  const [garmin] = await db.select().from(garminAccounts).where(eq(garminAccounts.userId, userId));
  const [plan] = await db.select().from(plans).where(and(eq(plans.userId, userId), eq(plans.active, true))).orderBy(desc(plans.createdAt)).limit(1);
  const upcoming = await db
    .select()
    .from(plannedSessions)
    .where(and(eq(plannedSessions.userId, userId), gte(plannedSessions.date, today), lte(plannedSessions.date, addDays(today, 7))))
    .orderBy(asc(plannedSessions.date));
  const [profile, activeGoals, mems, rems, summaries, week, health, recent] = await Promise.all([
    db.select().from(profiles).where(eq(profiles.userId, userId)).then((r) => r[0]),
    db.select().from(goals).where(and(eq(goals.userId, userId), eq(goals.status, "active"))),
    db.select().from(memories).where(and(eq(memories.userId, userId), eq(memories.active, true))).orderBy(asc(memories.createdAt)),
    db.select().from(reminders).where(eq(reminders.userId, userId)),
    db.select().from(dailySummaries).where(and(eq(dailySummaries.userId, userId), gte(dailySummaries.date, weekAgo))).orderBy(asc(dailySummaries.date)),
    db.select().from(trainingSessions).where(and(eq(trainingSessions.userId, userId), gte(trainingSessions.date, weekAgo))).orderBy(asc(trainingSessions.date)),
    db.select().from(healthDays).where(and(eq(healthDays.userId, userId), gte(healthDays.date, addDays(today, -1)))).orderBy(desc(healthDays.date)),
    db.select().from(messages).where(eq(messages.userId, userId)).orderBy(desc(messages.id)).limit(MAX_RECENT * 3),
  ]);

  const season = await seasonOverview(db, userId, today);
  const priorities = await trainingPriorities(db, userId, today);
  const fo = await friendsOverview(db, userId);
  const friendsLine = fo.friends.length
    ? `Friends: ${fo.friends.map((f) => `${f.name}${f.shares.joint ? " (joint workouts allowed)" : ""}`).join(", ")}`
    : null;
  const goalTitle = new Map(activeGoals.map((g) => [g.id, g.title]));
  const exRows = await db.select().from(exercises).where(and(eq(exercises.userId, userId), eq(exercises.archived, false))).orderBy(asc(exercises.name));
  const exTargets = await currentTargets(db, exRows.map((e) => e.id));
  const exerciseLines = exRows
    .filter((e) => exTargets.has(e.id))
    .slice(0, 40)
    .map((e) => {
      const t = exTargets.get(e.id)!;
      const next = nextStepText(t);
      return `  - ${e.name}: ${targetText(t)}${next ? ` (next: ${next})` : ""}`;
    });
  const goalEvents = await db.select().from(events).where(and(eq(events.userId, userId), isNotNull(events.goalId)));
  const progress = new Map((await Promise.all(activeGoals.map(async (g) => [g.id, await goalProgress(db, userId, g, today)] as const))));
  const [lastReview] = await db.select().from(messages).where(and(eq(messages.userId, userId), eq(messages.kind, "weekly_review"))).orderBy(desc(messages.id)).limit(1);

  const { result: todayData } = await TOOLS.find((t) => t.name === "get_day")!.run(tool, { date: today });
  const day = todayData as Awaited<ReturnType<typeof dayShape>>;

  const facts = [
    "Background facts about the user, for looking things up. Don't recite or comment on them unless they matter for what the user is asking right now.",
    `Now: ${localNowText(tz)} (${tz}). Today is ${today}.`,
    `User: ${user!.displayName}.`,
    garmin
      ? `Garmin: connected; synced ${garmin.lastSyncAt ? localNowText(tz, garmin.lastSyncAt) : "not yet"}${garmin.lastError ? ` (last sync failed: ${garmin.lastError}${garmin.lastError === "auth" ? " – ask the user to reconnect Garmin in Settings" : ""})` : ""}. Workouts and recovery data sync on their own; don't ask for numbers Garmin already has.`
      : "Garmin: not connected (the user can connect it in Settings).",
    profile &&
      ["Profile:", line("born", profile.birthYear), line("sex", profile.sex), line("height cm", profile.heightCm), line("sports", profile.sports), line("equipment", profile.equipment), line("can train on ISO weekdays", profile.availableDays), line("notes", profile.notes)]
        .filter(Boolean)
        .join("\n  "),
    activeGoals.length
      ? "Active goals (sub-goals indented under their goal):\n" + goalLines(activeGoals, progress, goalEvents).join("\n")
      : "Active goals: none yet. Start with goal setup.",
    prioritiesText(priorities),
    friendsLine,
    seasonFacts(season),
    exerciseLines.length ? "Exercise targets (library):\n" + exerciseLines.join("\n") : "Exercise library: empty. Add exercises as you recommend them.",
    lastReview ? `Last weekly review (${localDate(tz, lastReview.createdAt)}): ${lastReview.content.length > 700 ? `${lastReview.content.slice(0, 700)}…` : lastReview.content}` : null,
    mems.length ? "Things to remember:\n" + mems.map((m) => `  - [${m.id}] (${m.category}) ${m.content}`).join("\n") : null,
    rems.length
      ? "Reminders:\n" + rems.map((r) => `  - [${r.id}] ${r.kind}: ${r.label}${r.timeOfDay ? ` at ${r.timeOfDay}` : ""}${r.trigger ? ` (${r.trigger})` : ""}${r.enabled ? "" : " (off)"}`).join("\n")
      : "Reminders: none set (no morning or evening follow-ups yet).",
    `Today so far: ${day.meals.length} meals, ${day.totals.kcal} kcal, ${Math.round(day.totals.protein_g)} g protein, ${day.totals.water_ml} ml water` +
      (day.targets ? ` (targets: ${day.targets.kcal ?? "?"} kcal, ${day.targets.protein_g ?? "?"} g protein, ${day.targets.water_ml ?? "?"} ml water)` : " (no nutrition targets set)") +
      `; ${day.training.length} training sessions.`,
    health[0] ? `Latest health (${health[0].date}): ${[line("weight kg", health[0].weightKg), line("sleep h", health[0].sleepS ? (health[0].sleepS / 3600).toFixed(1) : null), line("resting HR", health[0].restingHr), line("HRV ms", health[0].hrvMs)].filter(Boolean).join(", ") || "none"}` : null,
    week.length
      ? "Training last 7 days:\n" + week.map((s) => `  - ${s.date} ${s.sport}${s.title ? `: ${s.title}` : ""}${s.durationS ? `, ${Math.round(s.durationS / 60)} min` : ""}${s.distanceM ? `, ${(s.distanceM / 1000).toFixed(1)} km` : ""}${s.rpe ? `, RPE ${s.rpe}` : ""}`).join("\n")
      : "Training last 7 days: none logged.",
    plan
      ? `Training plan: ${plan.name}` +
        (Array.isArray((plan.template as { week?: unknown[] }).week)
          ? "\n" + ((plan.template as { week: { day: string; focus: string; priority: string }[] }).week.map((w) => `  - ${w.day}: ${w.focus} (${w.priority})`).join("\n"))
          : "") +
        "\n  (get_plan has each session's details, swap options and benchmark tests)"
      : "Training plan: none yet.",
    upcoming.length
      ? "Planned sessions, next 7 days:\n" + upcoming.map((p) => `  - [${p.id}] ${p.date} ${p.sport ?? ""}: ${p.title}${p.status !== "planned" ? ` (${p.status})` : ""}${p.goalId ? ` → ${goalTitle.get(p.goalId) ?? "a goal"}` : p.sport !== "rest" ? " → no goal" : ""}`).join("\n")
      : "Planned sessions, next 7 days: none. Write the coming week with plan_week.",
    summaries.length ? "Daily summaries:\n" + summaries.map((s) => `  - ${s.date}: ${s.summary}`).join("\n") : null,
  ]
    .filter(Boolean)
    .join("\n\n");

  // Recent chat, oldest first: today's messages, or at least the last 30.
  const chrono = recent.reverse();
  const todays = chrono.filter((m) => localDate(tz, m.createdAt) === today);
  const pick = todays.length >= MAX_RECENT ? todays : chrono.slice(-Math.max(MAX_RECENT, todays.length));
  const history: Turn[] = [];
  let chars = 0;
  for (const m of pick.reverse()) {
    const hasPhoto = Array.isArray(m.attachments) && (m.attachments as { type: string }[]).some((a) => a.type === "image");
    const text = m.role === "tool" ? (m.receipt ? `[${m.receipt}]` : "") : `${hasPhoto ? "[sent a photo] " : ""}${m.content}`.trim();
    if (!text || m.role === "event") continue;
    chars += text.length;
    if (chars > MAX_RECENT_CHARS) break;
    const role = m.role === "user" ? "user" : "assistant";
    const prev = history[0];
    if (prev && prev.role === role) prev.text = `${text}\n${prev.text}`;
    else history.unshift({ role, text });
  }
  while (history[0]?.role === "assistant") history.shift(); // providers want a user message first

  return { tool, system: { rules: COACH_RULES, facts }, history, tools: TOOLS };
}

// Only for typing the get_day result above.
async function dayShape() {
  return {} as {
    meals: unknown[];
    totals: { kcal: number; protein_g: number; water_ml: number };
    targets: { kcal: number | null; protein_g: number | null; water_ml: number | null } | null;
    training: unknown[];
  };
}
