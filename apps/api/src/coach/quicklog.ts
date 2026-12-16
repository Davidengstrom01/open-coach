import { and, eq, like } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { auditLog, meals, messages, type Db } from "@open-coach/db";
import { buildContext } from "./context.js";
import { runTool } from "./tools.js";

interface QuickLog {
  /** Made on the phone; the same tap sent twice (e.g. after a lost connection) is logged once. */
  clientId: string;
  kind: "water" | "meal" | "weight";
  ml?: number;
  mealId?: string;
  kg?: number;
  /** When it was tapped (the phone may have been offline). */
  at?: string;
}

/** One-tap logging from the dashboards. Same tools as the coach, so it gets receipts and Undo. */
export async function quickLogRoutes(app: FastifyInstance, deps: { db: Db }) {
  const { db } = deps;
  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
  };

  app.post<{ Body: QuickLog }>(
    "/api/quicklog",
    {
      preHandler: requireUser,
      config: { rateLimit: { max: 120, timeWindow: "5 minutes" } },
      schema: {
        body: {
          type: "object",
          required: ["clientId", "kind"],
          additionalProperties: false,
          properties: {
            clientId: { type: "string", pattern: "^[A-Za-z0-9-]{8,64}$" },
            kind: { type: "string", enum: ["water", "meal", "weight"] },
            ml: { type: "number", minimum: 1, maximum: 5000 },
            mealId: { type: "string", format: "uuid" },
            kg: { type: "number", minimum: 20, maximum: 400 },
            at: { type: "string", format: "date-time" },
          },
        },
      },
    },
    async (req, reply) => {
      const userId = req.user!.id;
      const q = req.body;
      const tag = `"clientId":"${q.clientId}"`;
      const [dup] = await db.select({ id: messages.id }).from(messages).where(and(eq(messages.userId, userId), eq(messages.toolName, "quicklog"), like(messages.content, `%${tag}%`)));
      if (dup) return { duplicate: true };

      const ctx = await buildContext(db, userId);
      const at = q.at && new Date(q.at) < new Date(Date.now() + 60_000) ? q.at : new Date().toISOString();
      let out;
      if (q.kind === "water") {
        if (!q.ml) return reply.code(400).send({ error: "ml_required" });
        out = await runTool(ctx.tool, "log_water", { ml: q.ml, at });
      } else if (q.kind === "weight") {
        if (!q.kg) return reply.code(400).send({ error: "kg_required" });
        const date = new Intl.DateTimeFormat("en-CA", { timeZone: ctx.tool.tz }).format(new Date(at));
        out = await runTool(ctx.tool, "log_health", { weight_kg: q.kg, date });
      } else {
        const [m] = q.mealId ? await db.select().from(meals).where(and(eq(meals.id, q.mealId), eq(meals.userId, userId))) : [];
        if (!m) return reply.code(400).send({ error: "meal_not_found" });
        const input: Record<string, unknown> = { description: m.description, eaten_at: at };
        if (m.name) input.name = m.name;
        for (const [k, v] of [["kcal", m.kcal], ["protein_g", m.proteinG], ["carbs_g", m.carbsG], ["fat_g", m.fatG]] as const) if (v != null) input[k] = Number(v);
        out = await runTool(ctx.tool, "log_meal", input);
      }
      if (out.isError || !out.receipt) return reply.code(400).send({ error: "could_not_log" });
      const [msg] = await db
        .insert(messages)
        .values({ userId, role: "tool", kind: "receipt", toolName: "quicklog", receipt: out.receipt, toolCallId: out.auditId, content: JSON.stringify({ clientId: q.clientId, kind: q.kind }) })
        .returning();
      if (out.auditId) await db.update(auditLog).set({ messageId: msg!.id }).where(eq(auditLog.id, out.auditId));
      return { receipt: out.receipt, auditId: out.auditId };
    },
  );
}
