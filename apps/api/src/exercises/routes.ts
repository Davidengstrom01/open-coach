import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { exercises, exerciseTargets, strengthSets, trainingSessions, type Db } from "@open-coach/db";
import { currentTargets, exerciseHistory, nextStepText, targetText } from "./library.js";

const n = (max: number) => ({ type: ["number", "null"], minimum: 0, maximum: max });

export async function exerciseRoutes(app: FastifyInstance, deps: { db: Db }) {
  const { db } = deps;
  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
  };

  app.get("/api/exercises", { preHandler: requireUser }, async (req) => {
    const u = req.user!.id;
    const rows = await db.select().from(exercises).where(and(eq(exercises.userId, u), eq(exercises.archived, false))).orderBy(asc(exercises.name));
    const targets = await currentTargets(db, rows.map((e) => e.id));
    const usage = await db
      .select({ id: strengthSets.exerciseId, last: sql<string>`max(${trainingSessions.date})`, sessions: sql<number>`count(distinct ${trainingSessions.id})::int` })
      .from(strengthSets)
      .innerJoin(trainingSessions, eq(strengthSets.sessionId, trainingSessions.id))
      .where(eq(strengthSets.userId, u))
      .groupBy(strengthSets.exerciseId);
    const used = new Map(usage.map((x) => [x.id, x]));
    return rows.map((e) => {
      const t = targets.get(e.id);
      return { id: e.id, name: e.name, category: e.category, equipment: e.equipment, target: t ? targetText(t) : null, next: t ? nextStepText(t) : null, lastDone: used.get(e.id)?.last ?? null, sessions: used.get(e.id)?.sessions ?? 0 };
    });
  });

  app.get<{ Params: { id: string } }>("/api/exercises/:id", { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!.id;
    const [e] = await db.select().from(exercises).where(and(eq(exercises.id, req.params.id), eq(exercises.userId, u))).catch(() => []);
    if (!e) return reply.code(404).send({ error: "not_found" });
    const ts = await db.select().from(exerciseTargets).where(eq(exerciseTargets.exerciseId, e.id)).orderBy(desc(exerciseTargets.createdAt)).limit(20);
    const h = await exerciseHistory(db, u, e.id);
    const t = ts[0];
    return {
      id: e.id,
      name: e.name,
      aliases: e.aliases,
      category: e.category,
      equipment: e.equipment,
      focus: e.focus,
      cues: e.cues,
      notes: e.notes,
      garminName: e.garminName,
      target: t ? { sets: t.sets, repsMin: t.repsMin, repsMax: t.repsMax, weightKg: t.weightKg, durationS: t.durationS, load: t.load, restS: t.restS, stepKg: t.stepKg, text: targetText(t), next: nextStepText(t), reason: t.reason, setBy: t.setBy, at: t.createdAt } : null,
      targetHistory: ts.slice(1).map((x) => ({ at: x.createdAt, text: targetText(x), reason: x.reason, setBy: x.setBy })),
      best: h.best,
      e1rm: h.e1rm,
      sessions: h.sessions.slice(0, 10),
    };
  });

  /** The user changes a target by hand; it becomes the current one, and the coach sees it. */
  app.put<{ Params: { id: string }; Body: { sets: number | null; repsMin: number | null; repsMax: number | null; weightKg: number | null; restS: number | null; stepKg: number | null } }>(
    "/api/exercises/:id/target",
    {
      preHandler: requireUser,
      schema: {
        body: {
          type: "object",
          required: ["sets", "repsMin", "repsMax", "weightKg", "restS", "stepKg"],
          properties: { sets: n(20), repsMin: n(200), repsMax: n(200), weightKg: n(1000), restS: n(1800), stepKg: n(20) },
          additionalProperties: false,
        },
      },
    },
    async (req, reply) => {
      const u = req.user!.id;
      const [e] = await db.select().from(exercises).where(and(eq(exercises.id, req.params.id), eq(exercises.userId, u))).catch(() => []);
      if (!e) return reply.code(404).send({ error: "not_found" });
      const b = req.body;
      if (b.repsMin != null && b.repsMax != null && b.repsMin > b.repsMax) return reply.code(400).send({ error: "bad_range" });
      const [cur] = await db.select().from(exerciseTargets).where(eq(exerciseTargets.exerciseId, e.id)).orderBy(desc(exerciseTargets.createdAt)).limit(1);
      const int = (v: number | null) => (v == null ? null : Math.round(v));
      const [row] = await db
        .insert(exerciseTargets)
        .values({
          userId: u,
          exerciseId: e.id,
          sets: int(b.sets),
          repsMin: int(b.repsMin),
          repsMax: int(b.repsMax ?? b.repsMin),
          weightKg: b.weightKg,
          restS: int(b.restS),
          stepKg: b.stepKg || null,
          durationS: cur?.durationS ?? null,
          distanceM: cur?.distanceM ?? null,
          load: cur?.load ?? null,
          progression: cur?.progression ?? null,
          reason: "Changed by you",
          setBy: "user",
        })
        .returning();
      return { text: targetText(row!), next: nextStepText(row!) };
    },
  );
}
