import { and, count, eq, gt, isNull } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { authSessions, pairingTokens, users, type Db } from "@open-coach/db";
import { sha256 } from "../lib/crypto.js";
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

const publicUser = (u: SessionUser) => ({ id: u.id, displayName: u.displayName });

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

  const getOwner = async () => (await db.select().from(users).limit(1))[0] ?? null;

  app.get("/api/setup/status", async () => {
    const [row] = await db.select({ n: count() }).from(users);
    return { needsSetup: (row?.n ?? 0) === 0 };
  });

  const live = (t: string) =>
    and(eq(pairingTokens.tokenHash, sha256(t)), isNull(pairingTokens.usedAt), gt(pairingTokens.expiresAt, new Date()));

  /** Check a code without using it: tells the phone whether to ask for a name. */
  app.post<{ Body: { token: string } }>(
    "/api/pair/inspect",
    { ...strict, schema: { body: { type: "object", required: ["token"], additionalProperties: false, properties: { token } } } },
    async (req, reply) => {
      const [row] = await db.select().from(pairingTokens).where(live(req.body.token));
      if (!row) return reply.code(400).send({ error: "invalid_or_expired" });
      return { needsName: !(await getOwner()) };
    },
  );

  /** Use a code: creates the one user on first run, signs this phone in, signs out any other phone. */
  app.post<{ Body: { token: string; displayName?: string } }>(
    "/api/pair/claim",
    {
      ...strict,
      schema: { body: { type: "object", required: ["token"], additionalProperties: false, properties: { token, displayName } } },
    },
    async (req, reply) => {
      const result = await db.transaction(async (tx) => {
        const [row] = await tx.select().from(pairingTokens).where(live(req.body.token)).for("update");
        if (!row) return { error: "invalid_or_expired" as const };
        let [user] = await tx.select().from(users).limit(1);
        if (!user) {
          const name = req.body.displayName?.trim();
          if (!name) return { error: "name_required" as const }; // code stays unused
          [user] = await tx.insert(users).values({ displayName: name }).returning();
        }
        await tx.update(pairingTokens).set({ usedAt: new Date() }).where(eq(pairingTokens.id, row.id));
        await tx.delete(authSessions).where(eq(authSessions.userId, user!.id)); // one phone at a time
        return { user: user! };
      });
      if ("error" in result) return reply.code(400).send({ error: result.error });
      const s = await createSession(db, result.user.id, req.headers["user-agent"]);
      setCookie(reply, s.token, s.expiresAt);
      return { user: publicUser(result.user) };
    },
  );

  app.get("/api/auth/me", { preHandler: requireUser }, async (req) => ({ user: publicUser(req.user!) }));

  app.post("/api/auth/logout", async (req, reply) => {
    const t = req.cookies[SESSION_COOKIE];
    if (t) await deleteSession(db, t);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

}
