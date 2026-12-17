import { and, eq, gte, inArray, isNotNull, lte, ne, sql } from "drizzle-orm";
import { goals, plannedSessions, type Db } from "@open-coach/db";
import { daysBetween, seasonOverview } from "../coach/season.js";
import { activeGoalsWithProgress } from "./progress.js";

/** Most urgent first: behind, then not measured yet, then the rest; achieved goals need no training. */
const ORDER: Record<string, number> = { behind: 0, no_data: 1, measuring: 1, no_target: 2, on_track: 3, ahead: 4 };

/**
 * What training should serve right now, worked out by the app rather than guessed by the AI:
 * the next A event, the current phase, and the goals to train for in order of need, with when
 * each was last trained. Goals with sub-goals are trained through their sub-goals.
 */
export async function trainingPriorities(db: Db, userId: string, today: string) {
  const [o, rows] = await Promise.all([seasonOverview(db, userId, today), activeGoalsWithProgress(db, userId, today)]);
  const active = rows.filter((r) => r.goal.status === "active");
  const parents = new Set(active.map((r) => r.goal.parentId).filter(Boolean));
  const leaves = active.filter((r) => !parents.has(r.goal.id));
  const ids = leaves.map((r) => r.goal.id);
  const last = ids.length
    ? await db
        .select({ goalId: plannedSessions.goalId, date: sql<string>`max(${plannedSessions.date})` })
        .from(plannedSessions)
        .where(and(eq(plannedSessions.userId, userId), inArray(plannedSessions.goalId, ids), lte(plannedSessions.date, today), ne(plannedSessions.status, "skipped")))
        .groupBy(plannedSessions.goalId)
    : [];
  const lastBy = new Map(last.map((l) => [l.goalId, l.date]));
  const title = new Map(rows.map((r) => [r.goal.id, r.goal.title]));
  const list = leaves
    .map((r) => {
      const status = r.progress?.status ?? "no_target";
      return {
        id: r.goal.id,
        title: r.goal.title,
        partOf: r.goal.parentId ? (title.get(r.goal.parentId) ?? null) : null,
        status,
        fraction: r.progress?.fraction ?? null,
        deadline: r.goal.deadline,
        daysLeft: r.goal.deadline ? daysBetween(today, r.goal.deadline) : null,
        lastTrained: lastBy.get(r.goal.id) ?? null,
      };
    })
    .filter((g) => g.status !== "achieved")
    .sort((a, b) => (ORDER[a.status] ?? 5) - (ORDER[b.status] ?? 5) || (a.daysLeft ?? 9999) - (b.daysLeft ?? 9999));
  return {
    nextA: o.nextA ? { name: o.nextA.name, date: o.nextA.date, daysTo: o.nextA.daysTo } : null,
    phase: o.phase ? { name: o.phase.name, kind: o.phase.kind, focus: o.phase.focus, weeklyHours: o.phase.weeklyHours, week: o.phase.week, weeks: o.phase.weeks } : null,
    goals: list,
  };
}

export function prioritiesText(p: Awaited<ReturnType<typeof trainingPriorities>>) {
  if (!p.goals.length && !p.nextA && !p.phase) return "Training priorities: none yet. Help the user set a goal first.";
  const lines = ["Training priorities (worked out by the app; plan and recommend from these, most urgent first):"];
  if (p.nextA) lines.push(`  - Next A event: ${p.nextA.name} on ${p.nextA.date}, in ${p.nextA.daysTo} days`);
  if (p.phase) lines.push(`  - Phase: ${p.phase.name} (${p.phase.kind}), week ${p.phase.week} of ${p.phase.weeks}${p.phase.focus ? `, focus: ${p.phase.focus}` : ""}${p.phase.weeklyHours ? `, about ${p.phase.weeklyHours} h/week` : ""}`);
  p.goals.forEach((g, k) =>
    lines.push(
      `  ${k + 1}. [${g.id}] ${g.title}${g.partOf ? ` (for: ${g.partOf})` : ""}: ${g.status.replace("_", " ")}` +
        `${g.fraction != null ? `, ${Math.round(Math.min(1, Math.max(0, g.fraction)) * 100)}% of the way` : ""}` +
        `${g.daysLeft != null ? `, ${g.daysLeft} days left` : ""}, last trained ${g.lastTrained ?? "never"}`,
    ),
  );
  return lines.join("\n");
}

/** Goals that no session in the date range trains for. */
export async function uncovered(db: Db, userId: string, from: string, to: string, today: string) {
  const p = await trainingPriorities(db, userId, today);
  const rows = await db
    .select({ goalId: plannedSessions.goalId })
    .from(plannedSessions)
    .where(and(eq(plannedSessions.userId, userId), gte(plannedSessions.date, from), lte(plannedSessions.date, to), isNotNull(plannedSessions.goalId), ne(plannedSessions.status, "skipped")));
  const covered = new Set(rows.map((r) => r.goalId));
  return p.goals.filter((g) => !covered.has(g.id)).map((g) => `${g.title} (${g.status.replace("_", " ")})`);
}

/** The goal a session may point at: the user's, and active. */
export async function ownGoal(db: Db, userId: string, goalId: string | undefined) {
  if (!goalId) return null;
  const [g] = await db.select({ id: goals.id }).from(goals).where(and(eq(goals.id, goalId), eq(goals.userId, userId))).catch(() => []);
  return g ? g.id : undefined;
}
