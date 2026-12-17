import { eq } from "drizzle-orm";
import { aiProviders, settings, users, type Db } from "@open-coach/db";

export type ProviderRow = typeof aiProviders.$inferSelect;

/** Whether the owner lets people without their own AI use the owner's (on unless switched off). */
export async function ownerShares(db: Db, ownerId: string) {
  const [s] = await db.select().from(settings).where(eq(settings.userId, ownerId));
  return (s?.data as { share_ai?: boolean } | undefined)?.share_ai !== false;
}

export async function setOwnerSharing(db: Db, ownerId: string, share: boolean) {
  const [s] = await db.select().from(settings).where(eq(settings.userId, ownerId));
  const data = { ...((s?.data as object) ?? {}), share_ai: share };
  await db.insert(settings).values({ userId: ownerId, data }).onConflictDoUpdate({ target: settings.userId, set: { data } });
}

/**
 * The AI a user's coach talks to: their own if they connected one, otherwise the owner's
 * when the owner shares it. The key never leaves the server either way.
 */
export async function resolveProvider(db: Db, userId: string): Promise<{ row: ProviderRow; sharedBy: string | null } | null> {
  const [own] = await db.select().from(aiProviders).where(eq(aiProviders.userId, userId)).limit(1);
  if (own) return { row: own, sharedBy: null };
  const [owner] = await db.select().from(users).where(eq(users.role, "owner")).limit(1);
  if (!owner || owner.id === userId || !(await ownerShares(db, owner.id))) return null;
  const [shared] = await db.select().from(aiProviders).where(eq(aiProviders.userId, owner.id)).limit(1);
  return shared ? { row: shared, sharedBy: owner.displayName } : null;
}
