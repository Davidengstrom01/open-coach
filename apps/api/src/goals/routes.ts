import { and, eq, gte, lte } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { events, seasons, type Db } from "@open-coach/db";
import { seasonOverview } from "../coach/season.js";
import { localDate } from "../coach/time.js";
import { activeGoalsWithProgress } from "./progress.js";

const DATE = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" };
const text = (max: number) => ({ type: ["string", "null"], maxLength: max });

const EVENT_BODY = {
  type: "object",
  required: ["name", "date"],
  properties: {
    name: { type: "string", minLength: 1, maxLength: 120 },
    date: DATE,
    sport: text(60),
    priority: { enum: ["A", "B", "C"] },
    format: text(120),
    location: text(120),
    target: text(120),
    result: text(120),
    status: { enum: ["planned", "done", "dnf", "dns", "cancelled"] },
    notes: text(1000),
  },
  additionalProperties: false,
} as const;

interface EventBody {
  name: string;
  date: string;
  sport?: string | null;
  priority?: "A" | "B" | "C";
  format?: string | null;
  location?: string | null;
  target?: string | null;
  result?: string | null;
  status?: string;
  notes?: string | null;
}

export async function goalRoutes(app: FastifyInstance, deps: { db: Db }) {
  const { db } = deps;
  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
  };

  app.get("/api/dashboard/goals", { preHandler: requireUser }, async (req) => {
    const u = req.user!.id;
    const t = localDate(req.user!.timezone);
    const [o, goalRows] = await Promise.all([seasonOverview(db, u, t), activeGoalsWithProgress(db, u, t)]);
    const ev = (e: (typeof o.upcoming)[number] | (typeof o.recent)[number]) => ({
      id: e.id, name: e.name, date: e.date, sport: e.sport, priority: e.priority, format: e.format, location: e.location, target: e.target, result: e.result, status: e.status, notes: e.notes,
    });
    return {
      today: t,
      goals: goalRows.map(({ goal: g, progress: p }) => ({
        id: g.id,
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

  /** Add an event from the dashboard; it joins the season its date falls in. */
  app.post<{ Body: EventBody }>("/api/events", { preHandler: requireUser, schema: { body: EVENT_BODY } }, async (req) => {
    const u = req.user!.id;
    const b = req.body;
    const [s] = await db.select().from(seasons).where(and(eq(seasons.userId, u), lte(seasons.startsOn, b.date), gte(seasons.endsOn, b.date)));
    const [row] = await db.insert(events).values({ userId: u, seasonId: s?.id ?? null, ...b, priority: b.priority ?? "B", status: b.status ?? "planned" }).returning();
    return { id: row!.id };
  });

  app.put<{ Params: { id: string }; Body: EventBody }>("/api/events/:id", { preHandler: requireUser, schema: { body: EVENT_BODY } }, async (req, reply) => {
    const u = req.user!.id;
    const b = req.body;
    const [s] = await db.select().from(seasons).where(and(eq(seasons.userId, u), lte(seasons.startsOn, b.date), gte(seasons.endsOn, b.date)));
    const [row] = await db
      .update(events)
      .set({ ...b, seasonId: s?.id ?? null })
      .where(and(eq(events.id, req.params.id), eq(events.userId, u)))
      .returning()
      .catch(() => []);
    if (!row) return reply.code(404).send({ error: "not_found" });
    return { id: row.id };
  });

  app.delete<{ Params: { id: string } }>("/api/events/:id", { preHandler: requireUser }, async (req, reply) => {
    const [row] = await db.delete(events).where(and(eq(events.id, req.params.id), eq(events.userId, req.user!.id))).returning().catch(() => []);
    if (!row) return reply.code(404).send({ error: "not_found" });
    return { deleted: true };
  });
}
