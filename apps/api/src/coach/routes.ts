import { and, desc, eq, gte, inArray, lt } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { aiProviders, auditLog, healthDays, messages, trainingSessions, users, type Db } from "@open-coach/db";
import type { Encryptor } from "../lib/crypto.js";
import { undoWrite } from "./audit.js";
import { buildContext } from "./context.js";
import { LlmError, type RunTurn } from "./llm.js";
import { runTool } from "./tools.js";
import { weekStart } from "../dashboards/routes.js";
import { addDays, isValidTimeZone, localDate } from "./time.js";

export interface ChatDeps {
  db: Db;
  enc: Encryptor;
  runTurn: RunTurn;
}

export interface ChatMessage {
  id: number;
  role: "user" | "assistant" | "receipt";
  text: string;
  at: string;
  auditId?: string;
  undone?: boolean;
}

type MessageRow = typeof messages.$inferSelect;

function toChat(m: MessageRow, undone: Set<string>): ChatMessage | null {
  if (m.role === "tool") {
    if (!m.receipt) return null;
    return { id: m.id, role: "receipt", text: m.receipt, at: m.createdAt.toISOString(), ...(m.toolCallId && { auditId: m.toolCallId, undone: undone.has(m.toolCallId) }) };
  }
  if (m.role === "event" || !m.content) return null;
  return { id: m.id, role: m.role, text: m.content, at: m.createdAt.toISOString() };
}

async function undoneSet(db: Db, rows: MessageRow[]) {
  const ids = rows.map((r) => r.toolCallId).filter((x): x is string => !!x);
  if (!ids.length) return new Set<string>();
  const done = await db.select({ id: auditLog.id, undoneAt: auditLog.undoneAt }).from(auditLog).where(inArray(auditLog.id, ids));
  return new Set(done.filter((d) => d.undoneAt).map((d) => d.id));
}

export async function chatRoutes(app: FastifyInstance, deps: ChatDeps) {
  const { db, enc } = deps;
  const busy = new Set<string>();
  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
  };

  app.get<{ Querystring: { before?: number; limit?: number } }>(
    "/api/chat/messages",
    {
      preHandler: requireUser,
      schema: { querystring: { type: "object", properties: { before: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 1, maximum: 200 } } } },
    },
    async (req) => {
      const limit = req.query.limit ?? 60;
      const rows = await db
        .select()
        .from(messages)
        .where(and(eq(messages.userId, req.user!.id), req.query.before ? lt(messages.id, req.query.before) : undefined))
        .orderBy(desc(messages.id))
        .limit(limit);
      const undone = await undoneSet(db, rows);
      return {
        messages: rows.reverse().map((r) => toChat(r, undone)).filter(Boolean),
        hasMore: rows.length === limit,
      };
    },
  );

  app.post<{ Body: { text: string; tz?: string } }>(
    "/api/chat",
    {
      config: { rateLimit: { max: 60, timeWindow: "5 minutes" } },
      preHandler: requireUser,
      schema: {
        body: {
          type: "object",
          required: ["text"],
          additionalProperties: false,
          properties: { text: { type: "string", minLength: 1, maxLength: 4000 }, tz: { type: "string", maxLength: 64 } },
        },
      },
    },
    async (req, reply) => {
      const user = req.user!;
      const text = req.body.text.trim();
      if (!text) return reply.code(400).send({ error: "empty" });
      if (busy.has(user.id)) return reply.code(409).send({ error: "busy" });

      const [provider] = await db.select().from(aiProviders).where(eq(aiProviders.isDefault, true)).limit(1);
      if (!provider) return reply.code(409).send({ error: "no_ai" });

      busy.add(user.id);
      try {
        // Keep "today" right for the phone's time zone.
        const tz = req.body.tz;
        if (tz && tz !== user.timezone && isValidTimeZone(tz)) await db.update(users).set({ timezone: tz }).where(eq(users.id, user.id));

        const ctx = await buildContext(db, user.id);
        const [userMsg] = await db.insert(messages).values({ userId: user.id, role: "user", content: text }).returning();
        const created: MessageRow[] = [userMsg!];

        const exec = async (name: string, input: unknown) => {
          const out = await runTool(ctx.tool, name, input);
          if (out.receipt) {
            const [m] = await db
              .insert(messages)
              .values({ userId: user.id, role: "tool", kind: "receipt", toolName: name, receipt: out.receipt, toolCallId: out.auditId, content: JSON.stringify(out.result).slice(0, 4000) })
              .returning();
            created.push(m!);
            if (out.auditId) await db.update(auditLog).set({ messageId: m!.id }).where(eq(auditLog.id, out.auditId));
          }
          return { content: JSON.stringify(out.result).slice(0, 20_000), isError: out.isError };
        };

        try {
          const result = await deps.runTurn(
            { kind: provider.kind, model: provider.model, apiKey: provider.apiKeyEnc ? enc.decrypt(provider.apiKeyEnc) : null, baseUrl: provider.baseUrl },
            ctx,
            text,
            exec,
          );
          const reply_ = result.text || "Done.";
          const [m] = await db
            .insert(messages)
            .values({ userId: user.id, role: "assistant", content: reply_, provider: provider.kind, model: provider.model, inputTokens: result.inputTokens, outputTokens: result.outputTokens })
            .returning();
          created.push(m!);
          return { messages: created.map((r) => toChat(r, new Set())).filter(Boolean) };
        } catch (err) {
          const code = err instanceof LlmError ? err.code : "ai_error";
          req.log.error({ err }, "chat turn failed");
          return reply.code(502).send({ error: code, messages: created.map((r) => toChat(r, new Set())).filter(Boolean) });
        }
      } finally {
        busy.delete(user.id);
      }
    },
  );

  app.post<{ Body: { auditId: string } }>(
    "/api/chat/undo",
    {
      preHandler: requireUser,
      schema: { body: { type: "object", required: ["auditId"], additionalProperties: false, properties: { auditId: { type: "string", format: "uuid" } } } },
    },
    async (req, reply) => {
      const ok = await undoWrite(db, req.user!.id, req.body.auditId);
      if (!ok) return reply.code(409).send({ error: "cannot_undo" });
      return { ok: true };
    },
  );

  /** Numbers for the dashboard tiles at the top of the chat. */
  app.get("/api/today", { preHandler: requireUser }, async (req) => {
    const u = req.user!;
    const ctx = await buildContext(db, u.id);
    const { result } = await ctx.tools.find((t) => t.name === "get_day")!.run(ctx.tool, {});
    const day = result as { totals: { kcal: number; protein_g: number; water_ml: number }; targets: { kcal: number | null; protein_g: number | null; water_ml: number | null } | null };
    const today = localDate(u.timezone);
    // Same week as the dashboards: Monday to Sunday.
    const week = await db.select().from(trainingSessions).where(and(eq(trainingSessions.userId, u.id), gte(trainingSessions.date, weekStart(today))));
    const [health] = await db.select().from(healthDays).where(eq(healthDays.userId, u.id)).orderBy(desc(healthDays.date)).limit(1);
    const [weight] = await db.select({ w: healthDays.weightKg, date: healthDays.date }).from(healthDays).where(and(eq(healthDays.userId, u.id), gte(healthDays.weightKg, 0))).orderBy(desc(healthDays.date)).limit(1);
    return {
      date: today,
      diet: { kcal: day.totals.kcal, kcalTarget: day.targets?.kcal ?? null, proteinG: Math.round(day.totals.protein_g), proteinTarget: day.targets?.protein_g ?? null, waterMl: day.totals.water_ml, waterTarget: day.targets?.water_ml ?? null },
      training: { sessions7d: week.length, minutes7d: Math.round(week.reduce((a, s) => a + (s.durationS ?? 0), 0) / 60) },
      strength: { sessions7d: week.filter((s) => s.sport === "strength").length, lastDate: week.filter((s) => s.sport === "strength").map((s) => s.date).sort().at(-1) ?? null },
      health: { weightKg: weight?.w ?? null, restingHr: health?.restingHr ?? null, hrvMs: health?.hrvMs ?? null, sleepH: health?.sleepS ? Math.round((health.sleepS / 3600) * 10) / 10 : null },
    };
  });
}
