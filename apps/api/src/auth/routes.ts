import { and, count, eq, gt, isNull } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { authSessions, oneTimeTokens, users, type Db } from "@open-coach/db";
import { randomToken, sha256, type Encryptor } from "../lib/crypto.js";
import { hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from "../lib/password.js";
import { generateTotpSecret, totpUri, verifyTotp } from "../lib/totp.js";
import { createSession, deleteSession, resolveSession, SESSION_COOKIE, type SessionUser } from "./sessions.js";

export interface AuthDeps {
  db: Db;
  enc: Encryptor;
  /** One-time code printed in the server log while no user exists. */
  setupCode: () => string | null;
  clearSetupCode: () => void;
  cookieSecure: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    user: SessionUser | null;
    sessionId: string | null;
  }
}

const PAIR_TTL_MS = 5 * 60 * 1000;
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DUMMY_HASH = await hashPassword("timing-equaliser-not-a-password");
const strict = { config: { rateLimit: { max: 10, timeWindow: "15 minutes" } } };

const email = { type: "string", format: "email", maxLength: 254 } as const;
const password = { type: "string", minLength: MIN_PASSWORD_LENGTH, maxLength: 256 } as const;
const displayName = { type: "string", minLength: 1, maxLength: 80 } as const;
const code = { type: "string", pattern: "^[0-9 ]{6,7}$" } as const;
const token = { type: "string", minLength: 16, maxLength: 128 } as const;

function publicUser(u: SessionUser) {
  return { id: u.id, email: u.email, displayName: u.displayName, role: u.role, totpEnabled: u.totpEnabled };
}

export async function authRoutes(app: FastifyInstance, deps: AuthDeps) {
  const { db, enc } = deps;

  const setCookie = (reply: FastifyReply, value: string, expires: Date) =>
    reply.setCookie(SESSION_COOKIE, value, {
      httpOnly: true,
      secure: deps.cookieSecure,
      sameSite: "lax",
      path: "/",
      expires,
    });

  const signIn = async (req: FastifyRequest, reply: FastifyReply, user: SessionUser) => {
    const s = await createSession(db, user.id, req.headers["user-agent"]);
    setCookie(reply, s.token, s.expiresAt);
    return { user: publicUser(user) };
  };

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
  app.decorate("requireUser", requireUser);

  // ----- First-run setup -----

  app.get("/api/setup/status", async () => {
    const [row] = await db.select({ n: count() }).from(users);
    return { needsSetup: (row?.n ?? 0) === 0 };
  });

  app.post<{ Body: { setupCode: string; email: string; displayName: string; password: string } }>(
    "/api/setup",
    {
      ...strict,
      schema: {
        body: {
          type: "object",
          required: ["setupCode", "email", "displayName", "password"],
          additionalProperties: false,
          properties: { setupCode: { type: "string", maxLength: 64 }, email, displayName, password },
        },
      },
    },
    async (req, reply) => {
      const expected = deps.setupCode();
      if (!expected) return reply.code(409).send({ error: "already_set_up" });
      if (req.body.setupCode.trim() !== expected) return reply.code(403).send({ error: "bad_setup_code" });
      const [user] = await db
        .insert(users)
        .values({
          email: req.body.email.toLowerCase(),
          displayName: req.body.displayName,
          passwordHash: await hashPassword(req.body.password),
          role: "owner",
        })
        .returning();
      deps.clearSetupCode();
      return signIn(req, reply, user!);
    },
  );

  // ----- Sign in / out -----

  app.post<{ Body: { email: string; password: string; totp?: string } }>(
    "/api/auth/login",
    {
      ...strict,
      schema: {
        body: {
          type: "object",
          required: ["email", "password"],
          additionalProperties: false,
          properties: { email: { type: "string", maxLength: 254 }, password: { type: "string", maxLength: 256 }, totp: code },
        },
      },
    },
    async (req, reply) => {
      const [user] = await db.select().from(users).where(eq(users.email, req.body.email.toLowerCase()));
      const ok = await verifyPassword(req.body.password, user?.passwordHash ?? DUMMY_HASH);
      if (!user || !ok) return reply.code(401).send({ error: "bad_credentials" });
      if (user.totpEnabled) {
        if (!req.body.totp) return reply.code(401).send({ error: "totp_required" });
        if (!verifyTotp(enc.decrypt(user.totpSecretEnc!), req.body.totp))
          return reply.code(401).send({ error: "bad_totp" });
      }
      return signIn(req, reply, user);
    },
  );

  app.post("/api/auth/logout", async (req, reply) => {
    const t = req.cookies[SESSION_COOKIE];
    if (t) await deleteSession(db, t);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get("/api/auth/me", { preHandler: requireUser }, async (req) => ({ user: publicUser(req.user!) }));

  // ----- TOTP -----

  app.post("/api/auth/totp/setup", { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    if (u.totpEnabled) return reply.code(409).send({ error: "totp_already_enabled" });
    const secret = generateTotpSecret();
    await db.update(users).set({ totpSecretEnc: enc.encrypt(secret) }).where(eq(users.id, u.id));
    return { secret, uri: totpUri(secret, u.email) };
  });

  app.post<{ Body: { code: string } }>(
    "/api/auth/totp/enable",
    {
      ...strict,
      preHandler: requireUser,
      schema: { body: { type: "object", required: ["code"], additionalProperties: false, properties: { code } } },
    },
    async (req, reply) => {
      const u = req.user!;
      if (!u.totpSecretEnc) return reply.code(409).send({ error: "run_totp_setup_first" });
      if (!verifyTotp(enc.decrypt(u.totpSecretEnc), req.body.code)) return reply.code(400).send({ error: "bad_totp" });
      await db.update(users).set({ totpEnabled: true }).where(eq(users.id, u.id));
      return { ok: true };
    },
  );

  app.post<{ Body: { password: string; code: string } }>(
    "/api/auth/totp/disable",
    {
      ...strict,
      preHandler: requireUser,
      schema: {
        body: {
          type: "object",
          required: ["password", "code"],
          additionalProperties: false,
          properties: { password: { type: "string", maxLength: 256 }, code },
        },
      },
    },
    async (req, reply) => {
      const u = req.user!;
      if (!u.totpEnabled || !u.totpSecretEnc) return reply.code(409).send({ error: "totp_not_enabled" });
      const ok =
        (await verifyPassword(req.body.password, u.passwordHash)) && verifyTotp(enc.decrypt(u.totpSecretEnc), req.body.code);
      if (!ok) return reply.code(401).send({ error: "bad_credentials" });
      await db.update(users).set({ totpEnabled: false, totpSecretEnc: null }).where(eq(users.id, u.id));
      return { ok: true };
    },
  );

  // ----- Devices -----

  app.get("/api/auth/devices", { preHandler: requireUser }, async (req) => {
    const rows = await db
      .select({ id: authSessions.id, userAgent: authSessions.userAgent, createdAt: authSessions.createdAt, expiresAt: authSessions.expiresAt })
      .from(authSessions)
      .where(eq(authSessions.userId, req.user!.id));
    return { devices: rows.map((r) => ({ ...r, current: r.id === req.sessionId })) };
  });

  app.delete<{ Params: { id: string } }>("/api/auth/devices/:id", { preHandler: requireUser }, async (req) => {
    await db.delete(authSessions).where(and(eq(authSessions.id, req.params.id), eq(authSessions.userId, req.user!.id)));
    return { ok: true };
  });

  // ----- Pair a new device (QR code shown on a signed-in device) -----

  app.post("/api/auth/pair", { preHandler: requireUser }, async (req) => {
    const t = randomToken(24);
    const expiresAt = new Date(Date.now() + PAIR_TTL_MS);
    await db.insert(oneTimeTokens).values({ kind: "pair", tokenHash: sha256(t), userId: req.user!.id, createdBy: req.user!.id, expiresAt });
    return { token: t, path: `/pair#${t}`, expiresAt };
  });

  const consume = async (kind: "pair" | "invite", t: string) => {
    const [row] = await db
      .update(oneTimeTokens)
      .set({ usedAt: new Date() })
      .where(
        and(
          eq(oneTimeTokens.tokenHash, sha256(t)),
          eq(oneTimeTokens.kind, kind),
          isNull(oneTimeTokens.usedAt),
          gt(oneTimeTokens.expiresAt, new Date()),
        ),
      )
      .returning();
    return row ?? null;
  };

  app.post<{ Body: { token: string } }>(
    "/api/auth/pair/claim",
    { ...strict, schema: { body: { type: "object", required: ["token"], additionalProperties: false, properties: { token } } } },
    async (req, reply) => {
      const row = await consume("pair", req.body.token);
      if (!row?.userId) return reply.code(400).send({ error: "invalid_or_expired" });
      const [user] = await db.select().from(users).where(eq(users.id, row.userId));
      return signIn(req, reply, user!);
    },
  );

  // ----- Invites (owner adds more people; there is no open sign-up) -----

  app.post<{ Body: { role?: "athlete" | "coach" } }>(
    "/api/invites",
    {
      preHandler: requireOwner,
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          properties: { role: { type: "string", enum: ["athlete", "coach"] } },
        },
      },
    },
    async (req) => {
      const t = randomToken(24);
      const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
      await db.insert(oneTimeTokens).values({
        kind: "invite",
        tokenHash: sha256(t),
        createdBy: req.user!.id,
        role: req.body?.role ?? "athlete",
        expiresAt,
      });
      return { token: t, path: `/invite#${t}`, expiresAt };
    },
  );

  app.post<{ Body: { token: string; email: string; displayName: string; password: string } }>(
    "/api/invites/accept",
    {
      ...strict,
      schema: {
        body: {
          type: "object",
          required: ["token", "email", "displayName", "password"],
          additionalProperties: false,
          properties: { token, email, displayName, password },
        },
      },
    },
    async (req, reply) => {
      const addr = req.body.email.toLowerCase();
      const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, addr));
      if (existing) return reply.code(409).send({ error: "email_taken" });
      const row = await consume("invite", req.body.token);
      if (!row) return reply.code(400).send({ error: "invalid_or_expired" });
      const [user] = await db
        .insert(users)
        .values({
          email: addr,
          displayName: req.body.displayName,
          passwordHash: await hashPassword(req.body.password),
          role: row.role ?? "athlete",
        })
        .returning();
      return signIn(req, reply, user!);
    },
  );
}
