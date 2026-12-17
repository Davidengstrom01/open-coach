import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { events, type Db } from "@open-coach/db";
import { daysBetween, seasonOverview } from "../coach/season.js";
import { localDate } from "../coach/time.js";
import { activeGoalsWithProgress, rollUp } from "./progress.js";

export async function goalRoutes(app: FastifyInstance, deps: { db: Db }) {
  const { db } = deps;
  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
  };

  app.get("/api/dashboard/goals", { preHandler: requireUser }, async (req) => {
    const u = req.user!.id;
    const t = localDate(req.user!.timezone);
    const [o, goalRows] = await Promise.all([seasonOverview(db, u, t), activeGoalsWithProgress(db, u, t)]);
    // The event each goal is for: the next one, or the latest past one.
    const linked = (await db.select().from(events).where(and(eq(events.userId, u), isNotNull(events.goalId))).orderBy(asc(events.date)))
      .sort((a, b) => Number(a.date < t) - Number(b.date < t));
    const ev = (e: (typeof o.upcoming)[number] | (typeof o.recent)[number]) => ({
      id: e.id, name: e.name, date: e.date, sport: e.sport, priority: e.priority, format: e.format, location: e.location, target: e.target, result: e.result, status: e.status, notes: e.notes,
    });
    return {
      today: t,
      goals: goalRows.map(({ goal: g, progress: p }) => ({
        id: g.id,
        parentId: g.parentId,
        event: (() => {
          const e = linked.find((x) => x.goalId === g.id);
          return e ? { name: e.name, date: e.date, priority: e.priority, daysTo: daysBetween(t, e.date), result: e.result } : null;
        })(),
        subSummary: goalRows.some((x) => x.goal.parentId === g.id) ? rollUp(goalRows.filter((x) => x.goal.parentId === g.id).map((x) => x.progress)) : null,
        title: g.title,
        sport: g.sport,
        horizon: g.horizon,
        status: g.status,
        deadline: g.deadline,
        tests: (g.tests as string[]) ?? [],
        progress: p && {
          target: p.target,
          weekly: p.weekly,
          points: p.points,
          baseline: p.baseline,
          latest: p.latest,
          fraction: p.fraction,
          expectedFraction: p.expectedFraction,
          status: p.status,
        },
      })),
      season: o.season
        ? {
            name: o.season.name,
            startsOn: o.season.startsOn,
            endsOn: o.season.endsOn,
            focus: o.season.focus,
            isCurrent: o.season.isCurrent,
            phase: o.phase && { name: o.phase.name, kind: o.phase.kind, focus: o.phase.focus, week: o.phase.week, weeks: o.phase.weeks, endsOn: o.phase.endsOn, weeklyHours: o.phase.weeklyHours },
            phases: o.phases.map((p) => ({ name: p.name, kind: p.kind, startsOn: p.startsOn, endsOn: p.endsOn, focus: p.focus })),
          }
        : null,
      events: o.upcoming.map((e) => ({ ...ev(e), daysTo: e.daysTo })),
      pastEvents: o.recent.map(ev).reverse(),
    };
  });
}
