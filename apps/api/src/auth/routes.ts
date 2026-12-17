import { and, count, eq, gt, isNull, like } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { appConfig, authSessions, pairingTokens, users, type Db } from "@open-coach/db";
import { createPairingToken } from "./pairing.js";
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

const publicUser = (u: SessionUser) => ({ id: u.id, displayName: u.displayName, role: u.role });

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

  const getOwnerTx = async (tx: Pick<Db, "select">) => (await tx.select().from(users).where(eq(users.role, "owner")).limit(1))[0] ?? null;
  const getOwner = async () => (await db.select().from(users).where(eq(users.role, "owner")).limit(1))[0] ?? null;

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
      const [inviter] = row.createdBy ? await db.select().from(users).where(eq(users.id, row.createdBy)) : [];
      return { needsName: row.purpose === "invite" || (row.purpose === "setup" && !(await getOwner())), invitedBy: inviter?.displayName ?? null };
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
        const name = req.body.displayName?.trim();
        let user: SessionUser | undefined;
        if (row.purpose === "invite") {
          // A new person joins; the inviter must still be here.
          if (!name) return { error: "name_required" as const }; // code stays unused
          if (!row.createdBy) return { error: "invalid_or_expired" as const };
          [user] = await tx.insert(users).values({ displayName: name, role: "member", invitedBy: row.createdBy }).returning();
        } else if (row.purpose === "recovery") {
          [user] = row.forUserId
            ? await tx.select().from(users).where(eq(users.id, row.forUserId))
            : await tx.select().from(users).where(eq(users.role, "owner")).limit(1); // codes made before multi-user
          if (!user) return { error: "invalid_or_expired" as const };
        } else {
          // A setup code only ever makes the owner; once there is one, it's spent.
          if (await getOwnerTx(tx)) return { error: "invalid_or_expired" as const };
          if (!name) return { error: "name_required" as const };
          [user] = await tx.insert(users).values({ displayName: name, role: "owner" }).returning();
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

  /** Anyone signed in can invite someone: a one-time code for 24 hours. */
  app.post("/api/invites", { preHandler: requireUser, config: { rateLimit: { max: 10, timeWindow: "1 hour" } } }, async (req) => {
    const t = await createPairingToken(db, "invite", { createdBy: req.user!.id });
    return { token: t.token, path: t.path, expiresAt: t.expiresAt };
  });

  /** Everyone on this server. Names only, never anyone's data. */
  app.get("/api/people", { preHandler: requireUser }, async (req) => {
    const all = await db.select().from(users).orderBy(users.createdAt);
    const name = new Map(all.map((u) => [u.id, u.displayName]));
    const me = req.user!;
    return {
      canRemove: me.role === "owner",
      people: all.map((u) => ({ id: u.id, displayName: u.displayName, role: u.role, invitedBy: u.invitedBy ? (name.get(u.invitedBy) ?? null) : null, joined: u.createdAt, isMe: u.id === me.id })),
    };
  });

  /** The owner removes someone: their account and everything in it. */
  app.delete<{ Params: { id: string } }>("/api/people/:id", { preHandler: requireUser }, async (req, reply) => {
    if (req.user!.role !== "owner") return reply.code(403).send({ error: "owner_only" });
    if (req.params.id === req.user!.id) return reply.code(400).send({ error: "cannot_remove_self" });
    const [gone] = await db.delete(users).where(eq(users.id, req.params.id)).returning().catch(() => []);
    if (!gone) return reply.code(404).send({ error: "not_found" });
    // Server-wide settings keyed by user (calendar link, one-time flags) go too.
    await db.delete(appConfig).where(like(appConfig.key, `%:${gone.id}%`));
    return { removed: true };
  });

  app.get("/api/auth/me", { preHandler: requireUser }, async (req) => ({ user: publicUser(req.user!) }));

  app.post("/api/auth/logout", async (req, reply) => {
    const t = req.cookies[SESSION_COOKIE];
    if (t) await deleteSession(db, t);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

}
