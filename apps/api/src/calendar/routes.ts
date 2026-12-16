import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, eq, gte, like, lte } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { appConfig, events, plannedSessions, seasonPhases, users, type Db } from "@open-coach/db";
import { addDays, localDate } from "../coach/time.js";
import type { Encryptor } from "../lib/crypto.js";
import { buildIcs, type IcsItem } from "./ics.js";

const KEY = (userId: string) => `calendar_feed:${userId}`;

async function currentToken(db: Db, enc: Encryptor, userId: string) {
  const [r] = await db.select().from(appConfig).where(eq(appConfig.key, KEY(userId)));
  return r ? enc.decrypt(r.value) : null;
}

/** Who a feed token belongs to, compared in constant time. */
async function userForToken(db: Db, enc: Encryptor, token: string) {
  const rows = await db.select().from(appConfig).where(like(appConfig.key, "calendar_feed:%"));
  const given = Buffer.from(token);
  for (const r of rows) {
    const t = Buffer.from(enc.decrypt(r.value));
    if (t.length === given.length && timingSafeEqual(t, given)) return r.key.slice("calendar_feed:".length);
  }
  return null;
}

const PRIORITY = { A: "main target", B: "important", C: "tune-up" } as Record<string, string>;

/** The user's planned sessions, events and season phases as calendar items. */
export async function calendarItems(db: Db, userId: string, today: string): Promise<IcsItem[]> {
  const from = addDays(today, -30);
  const to = addDays(today, 180);
  const [sessions, evs, phases] = await Promise.all([
    db.select().from(plannedSessions).where(and(eq(plannedSessions.userId, userId), gte(plannedSessions.date, from), lte(plannedSessions.date, to))).orderBy(asc(plannedSessions.date)),
    db.select().from(events).where(and(eq(events.userId, userId), gte(events.date, addDays(today, -365)), lte(events.date, addDays(today, 730)))).orderBy(asc(events.date)),
    db.select().from(seasonPhases).where(and(eq(seasonPhases.userId, userId), gte(seasonPhases.endsOn, from), lte(seasonPhases.startsOn, addDays(today, 730)))).orderBy(asc(seasonPhases.startsOn)),
  ]);
  const items: IcsItem[] = [];
  for (const s of sessions) {
    if (s.sport === "rest") continue;
    const d = s.details as { description?: string; change_reason?: string };
    items.push({
      uid: `planned-${s.id}@open-coach`,
      date: s.date,
      summary: `${s.status === "done" ? "✓ " : ""}${s.title}`,
      description: [s.purpose, d?.description, d?.change_reason && `Changed: ${d.change_reason}`].filter(Boolean).join("\n\n") || null,
      cancelled: s.status === "skipped",
      updatedAt: s.updatedAt,
    });
  }
  for (const e of evs) {
    items.push({
      uid: `event-${e.id}@open-coach`,
      date: e.date,
      summary: `${e.name} (${e.priority})`,
      description: [e.format, e.target && `Target: ${e.target}`, e.result && `Result: ${e.result}`, `Priority ${e.priority}: ${PRIORITY[e.priority] ?? ""}`, e.notes].filter(Boolean).join("\n"),
      location: e.location,
      cancelled: e.status === "cancelled",
      updatedAt: e.updatedAt,
    });
  }
  for (const p of phases) {
    items.push({
      uid: `phase-${p.id}@open-coach`,
      date: p.startsOn,
      summary: `Phase: ${p.name}`,
      description: [`${p.startsOn} to ${p.endsOn}`, p.focus, p.weeklyHours && `About ${p.weeklyHours} h/week`].filter(Boolean).join("\n"),
      updatedAt: p.updatedAt,
    });
  }
  return items;
}

export async function calendarRoutes(app: FastifyInstance, opts: { db: Db; enc: Encryptor }) {
  const { db, enc } = opts;

  app.get("/api/calendar", async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
    const token = await currentToken(db, enc, req.user.id);
    return { enabled: !!token, path: token ? `/api/calendar/feed/${token}.ics` : null };
  });

  app.post<{ Body: { action: "enable" | "reset" | "disable" } }>(
    "/api/calendar",
    { schema: { body: { type: "object", required: ["action"], properties: { action: { enum: ["enable", "reset", "disable"] } } } } },
    async (req, reply) => {
      if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
      const key = KEY(req.user.id);
      if (req.body.action === "disable") {
        await db.delete(appConfig).where(eq(appConfig.key, key));
        return { enabled: false, path: null };
      }
      const existing = await currentToken(db, enc, req.user.id);
      const token = req.body.action === "enable" && existing ? existing : randomBytes(24).toString("base64url");
      const value = enc.encrypt(token);
      await db.insert(appConfig).values({ key, value }).onConflictDoUpdate({ target: appConfig.key, set: { value } });
      return { enabled: true, path: `/api/calendar/feed/${token}.ics` };
    },
  );

  // Fetched by the phone's calendar app, so it can't use the session cookie: the secret link is the key.
  app.get<{ Params: { file: string } }>(
    "/api/calendar/feed/:file",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const token = req.params.file.replace(/\.ics$/, "");
      const userId = /^[A-Za-z0-9_-]{20,64}$/.test(token) ? await userForToken(db, enc, token) : null;
      if (!userId) return reply.code(404).send({ error: "not_found" });
      const [u] = await db.select().from(users).where(eq(users.id, userId));
      if (!u) return reply.code(404).send({ error: "not_found" });
      const body = buildIcs({ name: "open-coach training", tz: u.timezone, items: await calendarItems(db, userId, localDate(u.timezone)) });
      return reply
        .header("content-type", "text/calendar; charset=utf-8")
        .header("cache-control", "private, max-age=300")
        .header("content-disposition", 'inline; filename="open-coach.ics"')
        .send(body);
    },
  );
}
