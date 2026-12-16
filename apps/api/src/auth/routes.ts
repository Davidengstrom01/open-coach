import { and, count, eq, gt, isNull } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { authSessions, pairingTokens, users, type Db } from "@open-coach/db";
import { sha256 } from "../lib/crypto.js";
import { createPairingToken } from "./pairing.js";
import { createSession, deleteSession, resolveSession, SESSION_COOKIE, type SessionUser } from "./sessions.js";

export interface AuthDeps {
  db: Db;
  cookieSecure: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    user: SessionUser | null;
    sessionId: string | null;
  }
}

const strict = { config: { rateLimit: { max: 20, timeWindow: "15 minutes" } } };
const token = { type: "string", minLength: 16, maxLength: 128 } as const;
const displayName = { type: "string", minLength: 1, maxLength: 80 } as const;

function publicUser(u: SessionUser) {
  return { id: u.id, displayName: u.displayName, role: u.role };
}

export async function authRoutes(app: FastifyInstance, deps: AuthDeps) {
  const { db } = deps;

  const setCookie = (reply: FastifyReply, value: string, expires: Date) =>
    reply.setCookie(SESSION_COOKIE, value, { httpOnly: true, secure: deps.cookieSecure, sameSite: "lax", path: "/", expires });

  app.decorateRequest("user", null);
  app.decorateRequest("sessionId", null);
  app.addHook("onRequest", async (req, reply) => {
    const t = req.cookies[SESSION_COOKIE];
    if (!t) return;
    const s = await resolveSession(db, t);
    if (!s) {
      reply.clearCookie(SESSION_COOKIE, { path: "/" });
      return;
    }
    req.user = s.user;
    req.sessionId = s.sessionId;
    if (s.renewed) setCookie(reply, t, s.expiresAt);
  });

  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
  };
  const requireOwner = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
    if (req.user.role !== "owner") return reply.code(403).send({ error: "owner_only" });
  };

  app.get("/api/setup/status", async () => {
    const [row] = await db.select({ n: count() }).from(users);
    return { needsSetup: (row?.n ?? 0) === 0 };
  });

  // ----- Pairing: the only way to sign a device in -----

  const findLive = async (t: string) => {
    const [row] = await db
      .select()
      .from(pairingTokens)
      .where(and(eq(pairingTokens.tokenHash, sha256(t)), isNull(pairingTokens.usedAt), gt(pairingTokens.expiresAt, new Date())));
    return row ?? null;
  };

  app.post<{ Body: { token: string } }>(
    "/api/pair/inspect",
    { ...strict, schema: { body: { type: "object", required: ["token"], additionalProperties: false, properties: { token } } } },
    async (req, reply) => {
      const row = await findLive(req.body.token);
      if (!row) return reply.code(400).send({ error: "invalid_or_expired" });
      return { purpose: row.purpose, needsName: !row.userId };
    },
  );

  app.post<{ Body: { token: string; displayName?: string } }>(
    "/api/pair/claim",
    {
      ...strict,
      schema: { body: { type: "object", required: ["token"], additionalProperties: false, properties: { token, displayName } } },
    },
    async (req, reply) => {
      const result = await db.transaction(async (tx) => {
        const [row] = await tx
          .update(pairingTokens)
          .set({ usedAt: new Date() })
          .where(and(eq(pairingTokens.tokenHash, sha256(req.body.token)), isNull(pairingTokens.usedAt), gt(pairingTokens.expiresAt, new Date())))
          .returning();
        if (!row) return { error: "invalid_or_expired" as const };
        if (row.userId) {
          const [u] = await tx.select().from(users).where(eq(users.id, row.userId));
          return u ? { user: u } : { error: "invalid_or_expired" as const };
        }
        const name = req.body.displayName?.trim();
        if (!name) return { error: "name_required" as const };
        if (row.purpose === "setup") {
          const [owners] = await tx.select({ n: count() }).from(users).where(eq(users.role, "owner"));
          if ((owners?.n ?? 0) > 0) return { error: "already_set_up" as const };
        }
        const [u] = await tx.insert(users).values({ displayName: name, role: row.role ?? "athlete" }).returning();
        return { user: u! };
      });
      if ("error" in result) {
        // A missing name must not burn the code.
        if (result.error === "name_required") await db.update(pairingTokens).set({ usedAt: null }).where(eq(pairingTokens.tokenHash, sha256(req.body.token)));
        return reply.code(400).send({ error: result.error });
      }
      const s = await createSession(db, result.user.id, req.headers["user-agent"]);
      setCookie(reply, s.token, s.expiresAt);
      return { user: publicUser(result.user) };
    },
  );

  /** "Add a device": a 5-minute QR code that signs another device in as you. */
  app.post("/api/pair", { preHandler: requireUser }, async (req) =>
    createPairingToken(db, { purpose: "device", userId: req.user!.id, createdBy: req.user!.id }),
  );

  /** Owner invites another person: a 7-day QR code or link; they pick their name. */
  app.post<{ Body: { role?: "athlete" | "coach" } }>(
    "/api/invites",
    {
      preHandler: requireOwner,
      schema: { body: { type: "object", additionalProperties: false, properties: { role: { type: "string", enum: ["athlete", "coach"] } } } },
    },
    async (req) => createPairingToken(db, { purpose: "invite", role: req.body?.role ?? "athlete", createdBy: req.user!.id }),
  );

  // ----- Session and devices -----

  app.get("/api/auth/me", { preHandler: requireUser }, async (req) => ({ user: publicUser(req.user!) }));

  app.post("/api/auth/logout", async (req, reply) => {
    const t = req.cookies[SESSION_COOKIE];
    if (t) await deleteSession(db, t);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get("/api/auth/devices", { preHandler: requireUser }, async (req) => {
    const rows = await db
      .select({ id: authSessions.id, userAgent: authSessions.userAgent, createdAt: authSessions.createdAt })
      .from(authSessions)
      .where(eq(authSessions.userId, req.user!.id));
    return { devices: rows.map((r) => ({ ...r, current: r.id === req.sessionId })) };
  });

  app.delete<{ Params: { id: string } }>("/api/auth/devices/:id", { preHandler: requireUser }, async (req) => {
    await db.delete(authSessions).where(and(eq(authSessions.id, req.params.id), eq(authSessions.userId, req.user!.id)));
    return { ok: true };
  });
}
