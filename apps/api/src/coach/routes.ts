import { and, desc, eq, gt, gte, inArray, lt } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { auditLog, healthDays, images, jointSessions, messages, plannedSessions, trainingSessions, users, type Db } from "@open-coach/db";
import type { Encryptor } from "../lib/crypto.js";
import { undoWrite } from "./audit.js";
import { seasonOverview } from "./season.js";
import { friendsOverview } from "../friends/friends.js";
import { activeGoalsWithProgress } from "../goals/progress.js";
import { buildContext } from "./context.js";
import { LlmError, type RunTurn } from "./llm.js";
import { BusyError, CantSeeImagesError, coachTurn, NoAiError, type MessageRow } from "./turn.js";
import type { TurnImage } from "./llm.js";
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
  /** A photo the user sent with this message. */
  imageId?: string;
  /** A button on a receipt: send a prepared workout to the watch. */
  action?: { type: "send_workout"; plannedSessionId: string; sent: boolean } | { type: "joint"; jointId: string; status: string };
  /** Set on messages the coach sent on its own: morning plan, evening follow-up, reminder. */
  kind?: "followup_am" | "followup_pm" | "reminder" | "weekly_review";
}


function toChat(m: MessageRow, undone: Set<string>, sent: Map<string, boolean> = new Map(), joint: Map<string, string> = new Map()): ChatMessage | null {
  if (m.role === "tool") {
    if (!m.receipt) return null;
    const out: ChatMessage = { id: m.id, role: "receipt", text: m.receipt, at: m.createdAt.toISOString(), ...(m.toolCallId && { auditId: m.toolCallId, undone: undone.has(m.toolCallId) }) };
    if (m.toolName === "prepare_watch_workout") {
      const id = (JSON.parse(m.content || "{}") as { planned_session_id?: string }).planned_session_id;
      if (id) out.action = { type: "send_workout", plannedSessionId: id, sent: sent.get(id) ?? false };
    }
    if (m.toolName === "joint_session") {
      const id = (JSON.parse(m.content || "{}") as { joint_id?: string }).joint_id;
      if (id && joint.has(id)) out.action = { type: "joint", jointId: id, status: joint.get(id)! };
    }
    return out;
  }
  if (m.role === "event" || (!m.content && !Array.isArray(m.attachments))) return null;
  const proactive = m.kind === "followup_am" || m.kind === "followup_pm" || m.kind === "reminder" || m.kind === "weekly_review";
  const imageId = Array.isArray(m.attachments) ? (m.attachments as { type: string; id: string }[]).find((a) => a.type === "image")?.id : undefined;
  return { id: m.id, role: m.role, text: m.content, at: m.createdAt.toISOString(), ...(proactive && { kind: m.kind as ChatMessage["kind"] }), ...(imageId && { imageId }) };
}

/** Where each joint-session invite in these messages stands (proposed, accepted, declined). */
async function jointStatus(db: Db, rows: MessageRow[]) {
  const ids = rows.filter((r) => r.toolName === "joint_session").map((r) => (JSON.parse(r.content || "{}") as { joint_id?: string }).joint_id).filter((x): x is string => !!x);
  if (!ids.length) return new Map<string, string>();
  const js = await db.select({ id: jointSessions.id, status: jointSessions.status }).from(jointSessions).where(inArray(jointSessions.id, ids));
  return new Map(js.map((j) => [j.id, j.status]));
}

async function undoneSet(db: Db, rows: MessageRow[]) {
  const ids = rows.map((r) => r.toolCallId).filter((x): x is string => !!x);
  if (!ids.length) return new Set<string>();
  const done = await db.select({ id: auditLog.id, undoneAt: auditLog.undoneAt }).from(auditLog).where(inArray(auditLog.id, ids));
  return new Set(done.filter((d) => d.undoneAt).map((d) => d.id));
}

/** Whether each prepared workout in these messages has been sent to the watch. */
async function sentSet(db: Db, userId: string, rows: MessageRow[]) {
  const ids = rows
    .filter((r) => r.toolName === "prepare_watch_workout")
    .map((r) => (JSON.parse(r.content || "{}") as { planned_session_id?: string }).planned_session_id)
    .filter((x): x is string => !!x);
  const out = new Map<string, boolean>();
  if (!ids.length) return out;
  const ps = await db.select({ id: plannedSessions.id, details: plannedSessions.details }).from(plannedSessions).where(and(eq(plannedSessions.userId, userId), inArray(plannedSessions.id, ids)));
  for (const p of ps) out.set(p.id, (p.details as { watch?: { status?: string } } | null)?.watch?.status === "sent");
  return out;
}

export async function chatRoutes(app: FastifyInstance, deps: ChatDeps) {
  const { db, enc } = deps;
  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
  };

  app.get<{ Querystring: { before?: number; after?: number; limit?: number } }>(
    "/api/chat/messages",
    {
      preHandler: requireUser,
      schema: { querystring: { type: "object", properties: { before: { type: "integer", minimum: 1 }, after: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 200 } } } },
    },
    async (req) => {
      const limit = req.query.limit ?? 60;
      const rows = await db
        .select()
        .from(messages)
        .where(and(eq(messages.userId, req.user!.id), req.query.before ? lt(messages.id, req.query.before) : undefined, req.query.after != null ? gt(messages.id, req.query.after) : undefined))
        .orderBy(desc(messages.id))
        .limit(limit);
      const undone = await undoneSet(db, rows);
      const sent = await sentSet(db, req.user!.id, rows);
      const joint = await jointStatus(db, rows);
      return {
        messages: rows.reverse().map((r) => toChat(r, undone, sent, joint)).filter(Boolean),
        hasMore: rows.length === limit,
      };
    },
  );

  app.post<{ Body: { text: string; tz?: string; image?: string } }>(
    "/api/chat",
    {
      config: { rateLimit: { max: 60, timeWindow: "5 minutes" } },
      preHandler: requireUser,
      bodyLimit: 6 * 1024 * 1024,
      schema: {
        body: {
          type: "object",
          required: ["text"],
          additionalProperties: false,
          properties: {
            text: { type: "string", maxLength: 4000 },
            tz: { type: "string", maxLength: 64 },
            image: { type: "string", maxLength: 5_600_000, pattern: "^data:image/(jpeg|png|webp);base64," },
          },
        },
      },
    },
    async (req, reply) => {
      const user = req.user!;
      const text = req.body.text.trim();
      let image: TurnImage | undefined;
      if (req.body.image) {
        const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/s.exec(req.body.image);
        const bytes = m ? Buffer.byteLength(m[2]!, "base64") : 0;
        if (!m || bytes > 4 * 1024 * 1024 || bytes < 100) return reply.code(400).send({ error: "bad_image" });
        image = { mime: m[1] as TurnImage["mime"], base64: m[2]! };
      }
      if (!text && !image) return reply.code(400).send({ error: "empty" });
      // Keep "today" right for the phone's time zone.
      const tz = req.body.tz;
      if (tz && tz !== user.timezone && isValidTimeZone(tz)) await db.update(users).set({ timezone: tz }).where(eq(users.id, user.id));
      try {
        const created = await coachTurn({ db, enc, runTurn: deps.runTurn, userId: user.id, text, saveAsUserMessage: true, replyKind: "chat", image });
        return { messages: created.map((r) => toChat(r, new Set())).filter(Boolean) };
      } catch (err) {
        if (err instanceof NoAiError) return reply.code(409).send({ error: "no_ai" });
        if (err instanceof CantSeeImagesError) return reply.code(400).send({ error: "ai_cant_see_images" });
        if (err instanceof BusyError) return reply.code(409).send({ error: "busy" });
        const code = err instanceof LlmError ? err.code : "ai_error";
        req.log.error({ err }, "chat turn failed");
        const created = ((err as { created?: MessageRow[] }).created ?? []).map((r) => toChat(r, new Set())).filter(Boolean);
        return reply.code(502).send({ error: code, messages: created });
      }
    },
  );

  /** A photo from the chat, only to its owner. */
  app.get<{ Params: { id: string } }>(
    "/api/images/:id",
    { preHandler: requireUser, schema: { params: { type: "object", properties: { id: { type: "string", format: "uuid" } } } } },
    async (req, reply) => {
      const [img] = await db.select().from(images).where(and(eq(images.id, req.params.id), eq(images.userId, req.user!.id)));
      if (!img) return reply.code(404).send({ error: "not_found" });
      return reply.header("content-type", img.mime).header("cache-control", "private, max-age=31536000, immutable").header("x-content-type-options", "nosniff").send(img.data);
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

  /** The Goals tile: the next event and how many measurable goals are on track. */
  async function goalsTile(db: Db, userId: string, today: string) {
    const [o, gs] = await Promise.all([seasonOverview(db, userId, today), activeGoalsWithProgress(db, userId, today)]);
    const active = gs.filter((g) => g.goal.status === "active");
    const measured = active.filter((g) => g.progress && g.progress.target.value != null && g.progress.status !== "no_data");
    const next = o.nextA ?? o.upcoming[0] ?? null;
    return {
      total: active.length,
      measured: measured.length,
      onTrack: measured.filter((g) => ["achieved", "ahead", "on_track"].includes(g.progress!.status)).length,
      nextEvent: next ? { name: next.name, daysTo: next.daysTo, priority: next.priority } : null,
    };
  }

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
      goals: await goalsTile(db, u.id, today),
      friends: await friendsOverview(db, u.id).then((o) => ({ count: o.friends.length, requests: o.incoming.length })),
    };
  });
}
