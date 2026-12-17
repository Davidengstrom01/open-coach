import { and, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { friendships, jointSessions, messages, users, type Db } from "@open-coach/db";
import { localDate } from "../coach/time.js";
import { areFriends, friendProfile, friendsOverview, friendship, respondJoint, setSharing, sharingOf } from "./friends.js";

const bool = { type: "boolean" } as const;

/**
 * Friends: requests and sharing switches are settings (the user's own choices about other people),
 * accepting a joint session is an approval like "Send to watch". No training data is entered here.
 */
export async function friendRoutes(app: FastifyInstance, deps: { db: Db }) {
  const { db } = deps;
  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
  };

  app.get("/api/friends", { preHandler: requireUser }, async (req) => ({ ...(await friendsOverview(db, req.user!.id)), sharing: await sharingOf(db, req.user!.id) }));

  app.put<{ Body: { goals: boolean; events: boolean; training: boolean; joint: boolean } }>(
    "/api/friends/sharing",
    { preHandler: requireUser, schema: { body: { type: "object", required: ["goals", "events", "training", "joint"], properties: { goals: bool, events: bool, training: bool, joint: bool }, additionalProperties: false } } },
    async (req) => {
      await setSharing(db, req.user!.id, req.body);
      return sharingOf(db, req.user!.id);
    },
  );

  app.post<{ Params: { userId: string } }>("/api/friends/:userId", { preHandler: requireUser, config: { rateLimit: { max: 30, timeWindow: "1 hour" } } }, async (req, reply) => {
    const me = req.user!.id;
    const other = req.params.userId;
    if (other === me) return reply.code(400).send({ error: "self" });
    const [u] = await db.select().from(users).where(eq(users.id, other)).catch(() => []);
    if (!u) return reply.code(404).send({ error: "not_found" });
    const f = await friendship(db, me, other);
    if (f?.status === "accepted") return { status: "friends" };
    if (f && f.addresseeId === me) {
      // They already asked you: asking back accepts.
      await db.update(friendships).set({ status: "accepted", respondedAt: new Date() }).where(eq(friendships.id, f.id));
      return { status: "friends" };
    }
    if (!f) {
      await db.insert(friendships).values({ requesterId: me, addresseeId: other });
      await db.insert(messages).values({ userId: other, role: "tool", kind: "receipt", toolName: "friend_request", receipt: `${req.user!.displayName} wants to be friends · answer in Settings → People`, content: "{}" });
    }
    return { status: "requested" };
  });

  app.post<{ Params: { requestId: string }; Body: { accept: boolean } }>(
    "/api/friends/requests/:requestId",
    { preHandler: requireUser, schema: { body: { type: "object", required: ["accept"], properties: { accept: bool }, additionalProperties: false } } },
    async (req, reply) => {
      const [f] = await db
        .select()
        .from(friendships)
        .where(and(eq(friendships.id, req.params.requestId), eq(friendships.addresseeId, req.user!.id), eq(friendships.status, "pending")))
        .catch(() => []);
      if (!f) return reply.code(404).send({ error: "not_found" });
      if (req.body.accept) await db.update(friendships).set({ status: "accepted", respondedAt: new Date() }).where(eq(friendships.id, f.id));
      else await db.delete(friendships).where(eq(friendships.id, f.id));
      return { status: req.body.accept ? "friends" : "declined" };
    },
  );

  /** Unfriend, or withdraw a request. */
  app.delete<{ Params: { userId: string } }>("/api/friends/:userId", { preHandler: requireUser }, async (req, reply) => {
    const f = await friendship(db, req.user!.id, req.params.userId).catch(() => null);
    if (!f) return reply.code(404).send({ error: "not_found" });
    await db.delete(friendships).where(eq(friendships.id, f.id));
    return { removed: true };
  });

  app.get<{ Params: { userId: string } }>("/api/friends/:userId/profile", { preHandler: requireUser }, async (req, reply) => {
    if (!(await areFriends(db, req.user!.id, req.params.userId).catch(() => false))) return reply.code(404).send({ error: "not_found" });
    return friendProfile(db, req.params.userId, localDate(req.user!.timezone));
  });

  /** The invitee answers a joint-session proposal (from the chat). */
  app.post<{ Params: { id: string }; Body: { accept: boolean } }>(
    "/api/joint/:id",
    { preHandler: requireUser, schema: { body: { type: "object", required: ["accept"], properties: { accept: bool }, additionalProperties: false } } },
    async (req, reply) => {
      const r = await respondJoint(db, req.user!.id, req.params.id, req.body.accept);
      if ("error" in r) return reply.code(r.error === "not_found" ? 404 : 409).send(r);
      return r;
    },
  );

  app.get<{ Params: { id: string } }>("/api/joint/:id", { preHandler: requireUser }, async (req, reply) => {
    const [j] = await db.select().from(jointSessions).where(eq(jointSessions.id, req.params.id)).catch(() => []);
    if (!j || (j.toUserId !== req.user!.id && j.fromUserId !== req.user!.id)) return reply.code(404).send({ error: "not_found" });
    const mine = j.toUserId === req.user!.id ? j.toDetails : j.fromDetails;
    return { id: j.id, date: j.date, sport: j.sport, title: j.title, plan: j.plan, yourPart: mine, status: j.status, invited: j.toUserId === req.user!.id };
  });
}
