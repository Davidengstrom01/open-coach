import { and, eq, gte, lt } from "drizzle-orm";
import { appConfig, dailySummaries, garminAccounts, messages, reminders, users, type Db } from "@open-coach/db";
import { runGarminSync } from "../garmin/sync.js";
import { runFoodSync } from "../food/livsmedelsverket.js";
import { seedLibrary } from "../exercises/library.js";
import { buildContext } from "../coach/context.js";
import type { RunTurn } from "../coach/llm.js";
import { addDays } from "../coach/time.js";
import { BusyError, coachTurn, NoAiError, providerConfig, type MessageKind } from "../coach/turn.js";
import type { Encryptor } from "../lib/crypto.js";
import type { Pusher } from "../push/push.js";
import { dueAt, localDate, zonedInstant } from "./due.js";

export interface JobDeps {
  db: Db;
  enc: Encryptor;
  runTurn: RunTurn;
  pusher: Pusher;
  log: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
}

/** What the coach is asked at each scheduled moment. Not shown to the user. */
const INSTRUCTIONS: Record<"followup_am" | "followup_pm" | "weekly_review" | "custom", (label: string) => string> = {
  followup_am: (label) =>
    `[Scheduled morning check-in: "${label}". The user didn't write this; you are starting the conversation.] ` +
    "Send today's plan in one message: the session from the plan (or rest), adjusted to last night's recovery data if it was poor, " +
    "with sets/reps/paces, which goal it moves forward (from the Training priorities), and a short nutrition focus. Offer an option A/B when the plan has swap options. Keep it short and specific. Don't log anything.",
  followup_pm: (label) =>
    `[Scheduled evening follow-up: "${label}". The user didn't write this; you are starting the conversation.] ` +
    "Ask how today went in one short, friendly message: what they did (minutes, distance, RPE, how it felt), food, water and weight if measured. " +
    "Mention what is already logged today so they don't repeat it. Don't log anything until they answer.",
  weekly_review: (label) =>
    `[Scheduled weekly review: "${label}". The user didn't write this; you are starting the conversation.] ` +
    "First call get_week_summary for this week. Then write the review in one message: what got done against the plan and last week (with the numbers), " +
    "one or two wins, what to adjust (recovery, food, missed sessions), and progress towards the goals and sub-goals, the current season phase and the next event. " +
    "Next week trains the goals in the Training priorities, most urgent first; check plan_week's report for goals left without a session. " +
    "Then make sure next week fits the phase: if next week has no planned sessions, write it with plan_week; if it does, adjust it only when this week calls for it, and say what changed. " +
    "End with one question about next week (availability, how the body feels). Keep it short and specific, with headings only if it gets long.",
  custom: (label) => `[Reminder the user asked for: "${label}". The user didn't write this.] Send it as one short, friendly message.`,
};

const TITLES: Record<string, string> = { followup_am: "Today's plan", followup_pm: "How did today go?", weekly_review: "Your week", custom: "Reminder" };
const REPLY_KIND: Record<string, MessageKind> = { followup_am: "followup_am", followup_pm: "followup_pm", weekly_review: "weekly_review", custom: "reminder" };

/** Everyone gets a Sunday 19:00 weekly review once; after that it's theirs to move or delete. */
export async function ensureWeeklyReview(db: JobDeps["db"]) {
  for (const u of await db.select().from(users)) {
    const key = `weekly_review_seeded:${u.id}`;
    const [done] = await db.select().from(appConfig).where(eq(appConfig.key, key));
    if (done) continue;
    const [has] = await db.select().from(reminders).where(and(eq(reminders.userId, u.id), eq(reminders.kind, "weekly_review")));
    if (!has) await db.insert(reminders).values({ userId: u.id, kind: "weekly_review", label: "Weekly review", timeOfDay: "19:00", days: [7] });
    await db.insert(appConfig).values({ key, value: new Date().toISOString() }).onConflictDoNothing();
  }
}

/** Retry a failed check-in at most this often (e.g. while a local model is down). */
const RETRY_MS = 5 * 60 * 1000;
const lastAttempt = new Map<string, number>();

export async function runDueReminders(deps: JobDeps, now = new Date()): Promise<number> {
  const { db } = deps;
  let fired = 0;
  for (const u of await db.select().from(users)) {
    for (const r of await db.select().from(reminders).where(eq(reminders.userId, u.id))) {
      const at = dueAt(r, now, u.timezone);
      if (!at) continue;
      if (now.getTime() - (lastAttempt.get(r.id) ?? 0) < RETRY_MS) continue;
      lastAttempt.set(r.id, now.getTime());
      if (r.kind === "followup_am") await freshGarmin(u.id, now, 10 * 60 * 1000, deps); // plan from last night's data
      try {
        const created = await coachTurn({ db, enc: deps.enc, runTurn: deps.runTurn, userId: u.id, text: INSTRUCTIONS[r.kind](r.label), saveAsUserMessage: false, replyKind: REPLY_KIND[r.kind]! });
        await db.update(reminders).set({ lastFiredAt: at }).where(eq(reminders.id, r.id));
        lastAttempt.delete(r.id);
        fired++;
        const reply = created.at(-1)!.content;
        await deps.pusher.notify(u.id, { title: TITLES[r.kind]!, body: reply.length > 160 ? `${reply.slice(0, 157)}…` : reply, url: "/", tag: r.kind });
        deps.log.info({ reminder: r.id, kind: r.kind }, "check-in sent");
      } catch (err) {
        if (err instanceof BusyError) lastAttempt.delete(r.id); // try again on the next tick
        else deps.log.warn({ err: err instanceof NoAiError ? "no AI set up" : (err as Error).message, reminder: r.id }, "check-in failed; will retry");
      }
    }
  }
  return fired;
}

const SUMMARY_RULES = `You write the user's training diary. From one day's logs and chat, write 1 to 3 short sentences of plain facts: what training was done (or rest), how food and recovery went against targets, and anything notable (pain, mood, schedule changes, decisions). Neutral wording: no judgement of food or effort (say \"6,275 kcal at a julbord\", not \"excessive\"). No advice, no greeting. If almost nothing happened, say so in one sentence.`;

/** After 03:00 local, write yesterday's summary if there is anything to summarize. */
export async function runDailySummaries(deps: JobDeps, now = new Date()): Promise<number> {
  const { db } = deps;
  let written = 0;
  for (const u of await db.select().from(users)) {
    const today = localDate(u.timezone, now);
    if (now < zonedInstant(today, "03:00", u.timezone)) continue;
    const day = addDays(today, -1);
    const key = `summary:${u.id}:${day}`;
    if (now.getTime() - (lastAttempt.get(key) ?? 0) < 30 * 60 * 1000) continue;
    const [existing] = await db.select().from(dailySummaries).where(and(eq(dailySummaries.userId, u.id), eq(dailySummaries.date, day)));
    if (existing) continue;
    lastAttempt.set(key, now.getTime());

    const ctx = await buildContext(db, u.id);
    const { result: logs } = await ctx.tools.find((t) => t.name === "get_day")!.run(ctx.tool, { date: day });
    const from = zonedInstant(day, "00:00", u.timezone);
    const to = zonedInstant(today, "00:00", u.timezone);
    const chat = await db.select().from(messages).where(and(eq(messages.userId, u.id), gte(messages.createdAt, from), lt(messages.createdAt, to)));
    const l = logs as { meals: unknown[]; training: unknown[]; health: unknown };
    if (!chat.length && !l.meals.length && !l.training.length && !l.health) continue;

    const cfg = await providerConfig(db, deps.enc, u.id);
    if (!cfg) continue;
    const transcript = chat
      .map((m) => (m.role === "tool" ? (m.receipt ? `[${m.receipt}]` : "") : m.role === "event" ? "" : `${m.role}: ${m.content}`))
      .filter(Boolean)
      .join("\n")
      .slice(-8000);
    try {
      const r = await deps.runTurn(
        cfg,
        { ...ctx, history: [], tools: [], system: { rules: SUMMARY_RULES, facts: `Date: ${day}\n\nLogs:\n${JSON.stringify(logs).slice(0, 8000)}` } },
        `Chat that day:\n${transcript || "(no messages)"}\n\nWrite the diary entry for ${day}.`,
        async () => ({ content: "{}" }),
      );
      if (!r.text.trim()) continue;
      await db.insert(dailySummaries).values({ userId: u.id, date: day, summary: r.text.trim().slice(0, 1000) }).onConflictDoNothing();
      written++;
      deps.log.info({ date: day }, "daily summary written");
    } catch (err) {
      deps.log.warn({ err: (err as Error).message, date: day }, "daily summary failed; will retry");
    }
  }
  return written;
}

/** Syncs Garmin if it hasn't been for `maxAgeMs` (and the last error isn't recent). Never throws. */
async function freshGarmin(userId: string, now: Date, maxAgeMs: number, deps: JobDeps) {
  const { db } = deps;
  const [a] = await db.select().from(garminAccounts).where(eq(garminAccounts.userId, userId));
  if (!a) return;
  if (a.lastSyncAt && now.getTime() - a.lastSyncAt.getTime() < maxAgeMs) return;
  if (a.lastErrorAt && now.getTime() - a.lastErrorAt.getTime() < 30 * 60 * 1000 && a.lastError !== "rate_limited") return;
  if (a.lastError === "auth") return; // needs a new login from the user
  try {
    const r = await runGarminSync(userId);
    if (r.newSessions.length) deps.log.info({ workouts: r.newSessions.length }, "Garmin workouts synced");
  } catch (err) {
    deps.log.warn({ err: (err as Error).message }, "Garmin sync failed");
  }
}

/** Every 30 minutes between 05:00 and midnight local time. */
export async function runGarminSyncs(deps: JobDeps, now = new Date()) {
  for (const u of await deps.db.select().from(users)) {
    const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: u.timezone, hour: "2-digit", hourCycle: "h23" }).format(now));
    if (hour >= 5) await freshGarmin(u.id, now, 30 * 60 * 1000, deps);
  }
}

/** Ticks every 30 s. Never runs two ticks at once. */
export function startScheduler(deps: JobDeps): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await ensureWeeklyReview(deps.db);
      for (const u of await deps.db.select({ id: users.id }).from(users)) await seedLibrary(deps.db, u.id);
      await runDueReminders(deps);
      await runGarminSyncs(deps);
      await runDailySummaries(deps);
      void runFoodSync(deps.db, deps.log);
    } catch (err) {
      deps.log.warn({ err: (err as Error).message }, "scheduler tick failed");
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, 30_000);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
