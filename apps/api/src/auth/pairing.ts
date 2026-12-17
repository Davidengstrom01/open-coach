import { and, eq, isNull } from "drizzle-orm";
import QRCode from "qrcode";
import { pairingTokens, type Db } from "@open-coach/db";
import { randomToken, sha256 } from "../lib/crypto.js";

export type Purpose = "setup" | "recovery" | "invite";

const MINUTE = 60 * 1000;
export const PAIRING_TTL_MS: Record<Purpose, number> = {
  setup: 7 * 24 * 60 * MINUTE,
  recovery: 15 * MINUTE,
  invite: 24 * 60 * MINUTE,
};

/**
 * Create a one-time pairing code. A new setup code replaces unused setup codes; a new
 * recovery code replaces that user's unused recovery codes. Invites stand on their own.
 */
export async function createPairingToken(db: Db, purpose: Purpose, opts: { forUserId?: string; createdBy?: string } = {}) {
  if (purpose === "setup") await db.delete(pairingTokens).where(and(eq(pairingTokens.purpose, "setup"), isNull(pairingTokens.usedAt)));
  if (purpose === "recovery" && opts.forUserId)
    await db.delete(pairingTokens).where(and(eq(pairingTokens.purpose, "recovery"), eq(pairingTokens.forUserId, opts.forUserId), isNull(pairingTokens.usedAt)));
  const token = randomToken(24);
  const expiresAt = new Date(Date.now() + PAIRING_TTL_MS[purpose]);
  await db.insert(pairingTokens).values({ purpose, tokenHash: sha256(token), expiresAt, forUserId: opts.forUserId ?? null, createdBy: opts.createdBy ?? null });
  return { token, path: `/pair#${token}`, expiresAt };
}

/** Text block with a terminal QR code, for the server log or the CLI. */
export async function pairingBanner(title: string, path: string, token: string, appUrl?: string) {
  const url = appUrl ? appUrl.replace(/\/$/, "") + path : null;
  const lines = ["", `=== ${title} ===`];
  if (url) {
    lines.push("Scan with your phone's camera, or open on the phone:", url, "", await QRCode.toString(url, { type: "terminal", small: true }));
  } else {
    lines.push("Set APP_URL in .env to get a scannable QR code.", "For now, open the app on your phone and paste this code:", token);
  }
  return lines.join("\n");
}
