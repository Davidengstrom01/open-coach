import { and, eq, gt } from "drizzle-orm";
import { authSessions, users, type Db } from "@open-coach/db";
import { randomToken, sha256 } from "../lib/crypto.js";

export const SESSION_COOKIE = "oc_session";
const DAY = 24 * 60 * 60 * 1000;
/** The phone stays signed in while used; 14 days without use and it must pair again. */
export const SESSION_TTL_MS = 14 * DAY;
/** Extend a session when it has less than this left, so active devices stay signed in. */
/** Renew at most about once a day. */
const RENEW_BELOW_MS = 13 * DAY;

export type SessionUser = typeof users.$inferSelect;

export async function createSession(db: Db, userId: string, userAgent?: string) {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await db.insert(authSessions).values({ id: sha256(token), userId, expiresAt, userAgent });
  return { token, expiresAt };
}

/** Returns the user for a session token, renewing the session if it is getting old. */
export async function resolveSession(db: Db, token: string) {
  const id = sha256(token);
  const [row] = await db
    .select({ session: authSessions, user: users })
    .from(authSessions)
    .innerJoin(users, eq(users.id, authSessions.userId))
    .where(and(eq(authSessions.id, id), gt(authSessions.expiresAt, new Date())));
  if (!row) return null;
  let expiresAt = row.session.expiresAt;
  if (expiresAt.getTime() - Date.now() < RENEW_BELOW_MS) {
    expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await db.update(authSessions).set({ expiresAt }).where(eq(authSessions.id, id));
  }
  return { sessionId: id, user: row.user, expiresAt, renewed: expiresAt !== row.session.expiresAt };
}

export async function deleteSession(db: Db, token: string) {
  await db.delete(authSessions).where(eq(authSessions.id, sha256(token)));
}
