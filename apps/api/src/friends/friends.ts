import { and, asc, desc, eq, gte, inArray, or } from "drizzle-orm";
import { auditLog, events, exercises, friendships, jointSessions, messages, plannedSessions, plans, settings, trainingSessions, users, type Db } from "@open-coach/db";
import { recordWrite } from "../coach/audit.js";
import { addDays } from "../coach/time.js";
import { weekStart } from "../dashboards/routes.js";
import { currentTargets, targetText } from "../exercises/library.js";
import { trainingPriorities } from "../goals/priorities.js";
import { activeGoalsWithProgress, rollUp } from "../goals/progress.js";
import { seasonOverview } from "../coach/season.js";

export interface Sharing { goals: boolean; events: boolean; training: boolean; joint: boolean }
const NONE: Sharing = { goals: false, events: false, training: false, joint: false };

/** What a person shares with their friends. Everything is off until they switch it on. */
export async function sharingOf(db: Db, userId: string): Promise<Sharing> {
  const [s] = await db.select().from(settings).where(eq(settings.userId, userId));
  return { ...NONE, ...((s?.data as { sharing?: Partial<Sharing> } | undefined)?.sharing ?? {}) };
}

export async function setSharing(db: Db, userId: string, next: Sharing) {
  const [s] = await db.select().from(settings).where(eq(settings.userId, userId));
  const data = { ...((s?.data as object) ?? {}), sharing: next };
  await db.insert(settings).values({ userId, data }).onConflictDoUpdate({ target: settings.userId, set: { data } });
}

const pair = (a: string, b: string) =>
  or(and(eq(friendships.requesterId, a), eq(friendships.addresseeId, b)), and(eq(friendships.requesterId, b), eq(friendships.addresseeId, a)));

export async function friendship(db: Db, a: string, b: string) {
  const [f] = await db.select().from(friendships).where(pair(a, b));
  return f ?? null;
}

export async function areFriends(db: Db, a: string, b: string) {
  return (await friendship(db, a, b))?.status === "accepted";
}

/** Accepted friends with what each shares, plus requests waiting either way. */
export async function friendsOverview(db: Db, userId: string) {
  const rows = await db.select().from(friendships).where(or(eq(friendships.requesterId, userId), eq(friendships.addresseeId, userId)));
  const otherIds = rows.map((r) => (r.requesterId === userId ? r.addresseeId : r.requesterId));
  const people = otherIds.length ? await db.select().from(users).where(inArray(users.id, otherIds)) : [];
  const name = new Map(people.map((p) => [p.id, p.displayName]));
  const friends = [];
  for (const r of rows.filter((x) => x.status === "accepted")) {
    const id = r.requesterId === userId ? r.addresseeId : r.requesterId;
    friends.push({ id, name: name.get(id) ?? "?", since: r.respondedAt, shares: await sharingOf(db, id) });
  }
  return {
    friends,
    incoming: rows.filter((r) => r.status === "pending" && r.addresseeId === userId).map((r) => ({ requestId: r.id, userId: r.requesterId, name: name.get(r.requesterId) ?? "?" })),
    outgoing: rows.filter((r) => r.status === "pending" && r.requesterId === userId).map((r) => ({ requestId: r.id, userId: r.addresseeId, name: name.get(r.addresseeId) ?? "?" })),
  };
}

/** A friend's profile: only the parts they share. Never chat, health, food or notes. */
export async function friendProfile(db: Db, friendId: string, today: string) {
  const share = await sharingOf(db, friendId);
  const [u] = await db.select().from(users).where(eq(users.id, friendId));
  const out: Record<string, unknown> = { id: friendId, name: u?.displayName ?? "?", shares: share };
  if (share.goals) {
    const rows = (await activeGoalsWithProgress(db, friendId, today)).filter((r) => r.goal.status === "active");
    out.goals = rows
      .filter((r) => !r.goal.parentId)
      .map((r) => {
        const subs = rows.filter((x) => x.goal.parentId === r.goal.id);
        const prog = (p: typeof r.progress) =>
          p && { status: p.status, fraction: p.fraction, unit: p.target.unit, target: p.target.value ?? null, latest: p.latest?.value ?? null, start: p.baseline?.value ?? null };
        return {
          title: r.goal.title,
          deadline: r.goal.deadline,
          horizon: r.goal.horizon,
          progress: prog(r.progress),
          subSummary: subs.length ? rollUp(subs.map((x) => x.progress)) : null,
          subs: subs.map((x) => ({ title: x.goal.title, progress: prog(x.progress) })),
        };
      });
  }
  if (share.events) {
    const evs = await db.select().from(events).where(and(eq(events.userId, friendId), gte(events.date, addDays(today, -90)))).orderBy(asc(events.date));
    out.events = evs.filter((e) => e.status !== "cancelled").map((e) => ({ name: e.name, date: e.date, sport: e.sport, priority: e.priority, format: e.format, result: e.result, status: e.status }));
  }
  if (share.training) {
    const monday = weekStart(today);
    const from = addDays(monday, -7 * 7);
    const rows = await db.select().from(trainingSessions).where(and(eq(trainingSessions.userId, friendId), gte(trainingSessions.date, from))).orderBy(desc(trainingSessions.date));
    const weeks = Array.from({ length: 8 }, (_, k) => ({ start: addDays(monday, -7 * (7 - k)), minutes: 0, sessions: 0, bySport: {} as Record<string, number> }));
    for (const r of rows) {
      const w = weeks.find((x) => x.start === weekStart(r.date));
      if (!w) continue;
      const min = Math.round((r.durationS ?? 0) / 60);
      w.minutes += min;
      w.sessions++;
      w.bySport[r.sport] = (w.bySport[r.sport] ?? 0) + min;
    }
    out.training = {
      weeks,
      recent: rows.slice(0, 6).map((r) => ({ date: r.date, sport: r.sport, title: r.title, minutes: r.durationS ? Math.round(r.durationS / 60) : null, km: r.distanceM ? Math.round(r.distanceM / 10) / 100 : null })),
    };
  }
  return out;
}

/** What a friend's coach may use to build a joint session, if the friend allows joint workouts. */
export async function jointData(db: Db, friendId: string, today: string) {
  if (!(await sharingOf(db, friendId)).joint) return null;
  const [u] = await db.select().from(users).where(eq(users.id, friendId));
  const pri = await trainingPriorities(db, friendId, today);
  const ex = await db.select().from(exercises).where(and(eq(exercises.userId, friendId), eq(exercises.archived, false)));
  const t = await currentTargets(db, ex.map((e) => e.id));
  const recent = await db.select().from(trainingSessions).where(and(eq(trainingSessions.userId, friendId), gte(trainingSessions.date, addDays(today, -14)))).orderBy(desc(trainingSessions.date));
  const upcoming = await db.select().from(plannedSessions).where(and(eq(plannedSessions.userId, friendId), gte(plannedSessions.date, today))).orderBy(asc(plannedSessions.date)).limit(10);
  const season = await seasonOverview(db, friendId, today);
  return {
    name: u?.displayName,
    phase: pri.phase,
    next_a_event: pri.nextA,
    goals_by_need: pri.goals.map((g) => ({ id: g.id, title: g.title, part_of: g.partOf, status: g.status, last_trained: g.lastTrained })),
    exercise_targets: ex.filter((e) => t.has(e.id)).map((e) => `${e.name}: ${targetText(t.get(e.id)!)}`),
    last_14_days: recent.map((r) => `${r.date} ${r.sport}${r.title ? ` ${r.title}` : ""}${r.durationS ? ` ${Math.round(r.durationS / 60)} min` : ""}${r.distanceM ? ` ${Math.round(r.distanceM / 100) / 10} km` : ""}${r.rpe ? ` RPE ${r.rpe}` : ""}`),
    planned_next: upcoming.map((p) => `${p.date} ${p.sport ?? ""} ${p.title} (${p.status})`),
    season: season.season?.name ?? null,
  };
}

let notify: ((userId: string, title: string, body: string) => Promise<void>) | null = null;
/** Lets the coach's tools send a push notification to a friend (set up by the app). */
export function configureFriends(d: { notify: (userId: string, title: string, body: string) => Promise<void> }) {
  notify = d.notify;
}

/** A receipt in someone's chat that points at a joint session (shows Accept / Decline to the invitee). */
async function chatNote(db: Db, userId: string, text: string, jointId: string) {
  await db.insert(messages).values({ userId, role: "tool", kind: "receipt", toolName: "joint_session", receipt: text, content: JSON.stringify({ joint_id: jointId }) });
}

export async function proposeJoint(
  db: Db,
  fromId: string,
  p: { toId: string; date: string; sport: string; title: string; plan: string; fromDetails?: string; toDetails?: string; fromGoalId?: string | null; toGoalId?: string | null },
) {
  const [row] = await db.insert(jointSessions).values({ fromUserId: fromId, ...p, toUserId: p.toId }).returning();
  const [from] = await db.select().from(users).where(eq(users.id, fromId));
  await chatNote(db, p.toId, `${from!.displayName} invites you to train together · ${p.title} · ${p.date}`, row!.id);
  await notify?.(p.toId, `${from!.displayName} wants to train together`, `${p.title} · ${p.date}`).catch(() => {});
  return row!;
}

async function activePlanId(db: Db, userId: string) {
  const [p] = await db.select().from(plans).where(eq(plans.userId, userId)).orderBy(desc(plans.createdAt)).limit(1);
  return p?.id ?? null;
}

/** The invitee accepts or declines. On accept the session lands in both plans, each with their own version. */
export async function respondJoint(db: Db, userId: string, jointId: string, accept: boolean) {
  const [j] = await db.select().from(jointSessions).where(and(eq(jointSessions.id, jointId), eq(jointSessions.toUserId, userId))).catch(() => []);
  if (!j) return { error: "not_found" as const };
  if (j.status !== "proposed") return { error: "already_answered" as const, status: j.status };
  if (!(await areFriends(db, j.fromUserId, j.toUserId))) return { error: "not_friends" as const };
  const [from] = await db.select().from(users).where(eq(users.id, j.fromUserId));
  const [to] = await db.select().from(users).where(eq(users.id, j.toUserId));
  await db.update(jointSessions).set({ status: accept ? "accepted" : "declined", respondedAt: new Date() }).where(eq(jointSessions.id, j.id));
  if (!accept) {
    await chatNote(db, j.fromUserId, `${to!.displayName} can't make it · ${j.title} · ${j.date}`, j.id);
    await notify?.(j.fromUserId, `${to!.displayName} declined`, `${j.title} · ${j.date}`).catch(() => {});
    return { status: "declined" as const };
  }
  for (const side of [
    { userId: j.fromUserId, other: to!.displayName, details: j.fromDetails, goalId: j.fromGoalId },
    { userId: j.toUserId, other: from!.displayName, details: j.toDetails, goalId: j.toGoalId },
  ]) {
    const [row] = await db
      .insert(plannedSessions)
      .values({
        userId: side.userId,
        planId: await activePlanId(db, side.userId),
        goalId: side.goalId,
        date: j.date,
        sport: j.sport,
        title: `${j.title} (with ${side.other})`,
        purpose: `Joint session with ${side.other}`,
        details: { description: [j.plan, side.details && `Your part: ${side.details}`].filter(Boolean).join("\n\n"), joint_id: j.id },
      })
      .returning();
    const auditId = await recordWrite(db, { userId: side.userId, tool: "joint_session", table: "planned_sessions", action: "create", before: null, after: row! });
    const [m] = await db
      .insert(messages)
      .values({ userId: side.userId, role: "tool", kind: "receipt", toolName: "joint_session_added", receipt: `Training with ${side.other} · ${j.title} · ${j.date} · added to your plan`, toolCallId: auditId, content: "{}" })
      .returning();
    await db.update(auditLog).set({ messageId: m!.id }).where(eq(auditLog.id, auditId));
  }
  await notify?.(j.fromUserId, `${to!.displayName} is in!`, `${j.title} · ${j.date}`).catch(() => {});
  return { status: "accepted" as const };
}

