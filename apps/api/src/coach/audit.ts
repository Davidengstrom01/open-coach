import { and, eq, isNull } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import {
  auditLog,
  goals,
  healthDays,
  meals,
  memories,
  nutritionTargets,
  plannedSessions,
  seasons,
  seasonPhases,
  events,
  exercises,
  exerciseTargets,
  profiles,
  reminders,
  tests,
  trainingSessions,
  waterLogs,
  type Db,
} from "@open-coach/db";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type DbOrTx = Db | Tx;

/** Tables the coach may write, and how to find one row again for undo. */
const TABLES = {
  meals: { table: meals, key: ["id"] },
  water_logs: { table: waterLogs, key: ["id"] },
  training_sessions: { table: trainingSessions, key: ["id"] },
  tests: { table: tests, key: ["id"] },
  goals: { table: goals, key: ["id"] },
  memories: { table: memories, key: ["id"] },
  reminders: { table: reminders, key: ["id"] },
  nutrition_targets: { table: nutritionTargets, key: ["id"] },
  health_days: { table: healthDays, key: ["userId", "date"] },
  profiles: { table: profiles, key: ["userId"] },
  planned_sessions: { table: plannedSessions, key: ["id"] },
  seasons: { table: seasons, key: ["id"] },
  season_phases: { table: seasonPhases, key: ["id"] },
  events: { table: events, key: ["id"] },
  exercises: { table: exercises, key: ["id"] },
  exercise_targets: { table: exerciseTargets, key: ["id"] },
} as const;

export type AuditTable = keyof typeof TABLES;
type Row = Record<string, unknown>;

function where(name: AuditTable, row: Row) {
  const t = TABLES[name].table as unknown as Record<string, Parameters<typeof eq>[0]>;
  const conds = TABLES[name].key.map((k) => eq(t[k]!, row[k]));
  return conds.length === 1 ? conds[0]! : and(...conds)!;
}

const toJson = (row: Row | null) => (row ? JSON.parse(JSON.stringify(row)) : null);

/** Record one write so it can be undone. */
export async function recordWrite(
  db: DbOrTx,
  e: { userId: string; tool: string; table: AuditTable; action: "create" | "update" | "delete"; before: Row | null; after: Row | null; messageId?: number },
) {
  const keyRow = (e.after ?? e.before)!;
  const [row] = await db
    .insert(auditLog)
    .values({
      userId: e.userId,
      tool: e.tool,
      tableName: e.table,
      rowId: JSON.stringify(TABLES[e.table].key.map((k) => keyRow[k])),
      action: e.action,
      before: toJson(e.before),
      after: toJson(e.after),
      messageId: e.messageId,
    })
    .returning({ id: auditLog.id });
  return row!.id;
}

/** Record a change of many rows of one table as one undoable write (e.g. planning a whole week). */
export async function recordBatch(
  db: DbOrTx,
  e: { userId: string; tool: string; table: AuditTable; created: Row[]; deleted: Row[]; updated?: { before: Row; after: Row }[] },
) {
  const [row] = await db
    .insert(auditLog)
    .values({
      userId: e.userId,
      tool: e.tool,
      tableName: e.table,
      rowId: JSON.stringify({ created: e.created.length, deleted: e.deleted.length, updated: e.updated?.length ?? 0 }),
      action: "batch",
      before: toJson({ deleted: e.deleted, updated: (e.updated ?? []).map((u) => u.before) }),
      after: toJson({ created: e.created }),
    })
    .returning({ id: auditLog.id });
  return row!.id;
}

/** Revive JSON values (dates come back as strings) for an insert/update. */
function revive(name: AuditTable, row: Row): Row {
  const out: Row = { ...row };
  for (const k of ["createdAt", "updatedAt", "eatenAt", "at", "startedAt", "lastFiredAt"]) {
    if (typeof out[k] === "string") out[k] = new Date(out[k] as string);
  }
  void name;
  return out;
}

/** Undo one recorded write. Returns false if it was already undone or isn't this user's. */
export async function undoWrite(db: Db, userId: string, auditId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [a] = await tx
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.id, auditId), eq(auditLog.userId, userId), isNull(auditLog.undoneAt)))
      .for("update");
    if (!a) return false;
    const name = a.tableName as AuditTable;
    const spec = TABLES[name];
    if (!spec) return false;
    const table = spec.table as unknown as PgTable;
    const before = a.before as Row | null;
    const after = a.after as Row | null;
    if (a.action === "create" && after) {
      await tx.delete(table).where(where(name, after));
    } else if (a.action === "update" && before) {
      await tx.update(table).set(revive(name, before)).where(where(name, before));
    } else if (a.action === "delete" && before) {
      await tx.insert(table).values(revive(name, before));
    } else if (a.action === "batch") {
      const b = (before ?? {}) as { deleted?: Row[]; updated?: Row[] };
      const c = (after ?? {}) as { created?: Row[] };
      for (const r of c.created ?? []) await tx.delete(table).where(where(name, r));
      for (const r of b.updated ?? []) await tx.update(table).set(revive(name, r)).where(where(name, r));
      for (const r of b.deleted ?? []) await tx.insert(table).values(revive(name, r));
    }
    await tx.update(auditLog).set({ undoneAt: new Date() }).where(eq(auditLog.id, a.id));
    return true;
  });
}
