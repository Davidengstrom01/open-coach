import { and, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { pushSubscriptions, type Db } from "@open-coach/db";
import type { Encryptor } from "../lib/crypto.js";
import { vapidKeys, type Pusher } from "./push.js";

export async function pushRoutes(app: FastifyInstance, deps: { db: Db; enc: Encryptor; pusher: Pusher }) {
  const { db, enc } = deps;
  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
  };

  app.get("/api/push/key", { preHandler: requireUser }, async () => ({ publicKey: (await vapidKeys(db, enc)).publicKey }));

  app.get("/api/push/status", { preHandler: requireUser }, async (req) => {
    const subs = await db.select({ endpoint: pushSubscriptions.endpoint }).from(pushSubscriptions).where(eq(pushSubscriptions.userId, req.user!.id));
    return { endpoints: subs.map((s) => s.endpoint) };
  });

  app.post<{ Body: { endpoint: string; keys: { p256dh: string; auth: string } } }>(
    "/api/push/subscribe",
    {
      preHandler: requireUser,
      schema: {
        body: {
          type: "object",
          required: ["endpoint", "keys"],
          properties: {
            endpoint: { type: "string", pattern: "^https://", maxLength: 2000 },
            keys: { type: "object", required: ["p256dh", "auth"], properties: { p256dh: { type: "string", maxLength: 200 }, auth: { type: "string", maxLength: 100 } } },
          },
        },
      },
    },
    async (req) => {
      const { endpoint, keys } = req.body;
      await db
        .insert(pushSubscriptions)
        .values({ userId: req.user!.id, endpoint, p256dh: keys.p256dh, auth: keys.auth, userAgent: req.headers["user-agent"] })
        .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: { userId: req.user!.id, p256dh: keys.p256dh, auth: keys.auth } });
      return { ok: true };
    },
  );

  app.post<{ Body: { endpoint: string } }>(
    "/api/push/unsubscribe",
    { preHandler: requireUser, schema: { body: { type: "object", required: ["endpoint"], properties: { endpoint: { type: "string", maxLength: 2000 } } } } },
    async (req) => {
      await db.delete(pushSubscriptions).where(and(eq(pushSubscriptions.userId, req.user!.id), eq(pushSubscriptions.endpoint, req.body.endpoint)));
      return { ok: true };
    },
  );

  app.post("/api/push/test", { preHandler: requireUser, config: { rateLimit: { max: 5, timeWindow: "5 minutes" } } }, async (req) => {
    const sent = await deps.pusher.notify(req.user!.id, { title: "open-coach", body: "Notifications work. Your coach can reach you.", url: "/", tag: "test" });
    return { sent };
  });
}
