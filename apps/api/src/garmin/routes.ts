import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { garminAccounts, type Db } from "@open-coach/db";
import type { Encryptor } from "../lib/crypto.js";
import { GarminBridgeError, type GarminBridge } from "./bridge.js";
import { isSyncing, runGarminSync } from "./sync.js";

/** A login waiting for its MFA code. Kept in memory only, for 10 minutes. */
const pendingMfa = new Map<string, { state: unknown; expires: number }>();

export async function garminRoutes(app: FastifyInstance, deps: { db: Db; enc: Encryptor; bridge: GarminBridge }) {
  const { db, enc, bridge } = deps;
  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
  };
  const fail = (reply: FastifyReply, err: unknown) => {
    const code = err instanceof GarminBridgeError ? err.code : "garmin_error";
    const status = code === "auth" ? 401 : code === "rate_limited" ? 429 : code === "missing_credentials" || code === "missing_code" ? 400 : 502;
    return reply.code(status).send({ error: `garmin_${code}` });
  };

  /** Save the tokens and pull 2 weeks of recovery and a month of workouts in the background. */
  const connect = async (userId: string, tokens: string, name: string | null) => {
    await db
      .insert(garminAccounts)
      .values({ userId, tokensEnc: enc.encrypt(tokens), displayName: name })
      .onConflictDoUpdate({ target: garminAccounts.userId, set: { tokensEnc: enc.encrypt(tokens), displayName: name, lastError: null, lastErrorAt: null } });
    runGarminSync(userId, { days: 14, activityDays: 30, announce: false }).catch((err) => app.log.warn({ err: (err as Error).message }, "first Garmin sync failed"));
    return { connected: true, name };
  };

  app.get("/api/garmin/status", { preHandler: requireUser }, async (req) => {
    const [a] = await db.select().from(garminAccounts).where(eq(garminAccounts.userId, req.user!.id));
    if (!a) return { connected: false, mfaPending: (pendingMfa.get(req.user!.id)?.expires ?? 0) > Date.now() };
    return { connected: true, name: a.displayName, lastSyncAt: a.lastSyncAt, lastSyncSummary: a.lastSyncSummary, lastError: a.lastError, lastErrorAt: a.lastErrorAt, syncing: isSyncing(req.user!.id) };
  });

  app.post<{ Body: { email: string; password: string } }>(
    "/api/garmin/login",
    {
      preHandler: requireUser,
      config: { rateLimit: { max: 5, timeWindow: "15 minutes" } },
      schema: {
        body: {
          type: "object",
          required: ["email", "password"],
          additionalProperties: false,
          properties: { email: { type: "string", minLength: 3, maxLength: 254 }, password: { type: "string", minLength: 1, maxLength: 256 } },
        },
      },
    },
    async (req, reply) => {
      try {
        const r = await bridge.login(req.body.email.trim(), req.body.password);
        if ("mfa" in r) {
          pendingMfa.set(req.user!.id, { state: r.state, expires: Date.now() + 10 * 60 * 1000 });
          return { mfa: true };
        }
        return await connect(req.user!.id, r.tokens, r.name);
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Body: { code: string } }>(
    "/api/garmin/mfa",
    {
      preHandler: requireUser,
      config: { rateLimit: { max: 10, timeWindow: "15 minutes" } },
      schema: { body: { type: "object", required: ["code"], additionalProperties: false, properties: { code: { type: "string", pattern: "^[0-9 ]{4,10}$" } } } },
    },
    async (req, reply) => {
      const p = pendingMfa.get(req.user!.id);
      if (!p || p.expires < Date.now()) return reply.code(400).send({ error: "garmin_mfa_expired" });
      try {
        const r = await bridge.loginMfa(p.state, req.body.code.replace(/\s/g, ""));
        pendingMfa.delete(req.user!.id);
        return await connect(req.user!.id, r.tokens, r.name);
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post("/api/garmin/sync", { preHandler: requireUser, config: { rateLimit: { max: 10, timeWindow: "15 minutes" } } }, async (req, reply) => {
    try {
      const r = await runGarminSync(req.user!.id, { days: 2, activityDays: 7 });
      return { ok: true, days: r.days, newWorkouts: r.newSessions.length, matched: r.matched };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.delete("/api/garmin", { preHandler: requireUser }, async (req) => {
    await db.delete(garminAccounts).where(eq(garminAccounts.userId, req.user!.id));
    pendingMfa.delete(req.user!.id);
    return { ok: true };
  });
}
