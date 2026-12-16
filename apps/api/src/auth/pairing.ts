import { and, eq, isNull } from "drizzle-orm";
import QRCode from "qrcode";
import { pairingTokens, type Db } from "@open-coach/db";
import { randomToken, sha256 } from "../lib/crypto.js";

type Purpose = (typeof pairingTokens.$inferInsert)["purpose"];
type Role = "owner" | "athlete" | "coach";

const MINUTE = 60 * 1000;
export const PAIRING_TTL_MS: Record<Purpose, number> = {
  setup: 7 * 24 * 60 * MINUTE,
  device: 5 * MINUTE,
  invite: 7 * 24 * 60 * MINUTE,
  recovery: 15 * MINUTE,
};

/** Create a one-time pairing code. With userId the device signs in as that user; without, a new user gets `role`. */
export async function createPairingToken(
  db: Db,
  opts: { purpose: Purpose; userId?: string; role?: Role; createdBy?: string },
) {
  const token = randomToken(24);
  const expiresAt = new Date(Date.now() + PAIRING_TTL_MS[opts.purpose]);
  await db.insert(pairingTokens).values({
    purpose: opts.purpose,
    tokenHash: sha256(token),
    userId: opts.userId,
    role: opts.role,
    createdBy: opts.createdBy,
    expiresAt,
  });
  return { token, path: `/pair#${token}`, expiresAt };
}

/** Replace any unused first-run code with a fresh one. */
export async function freshSetupToken(db: Db) {
  await db.delete(pairingTokens).where(and(eq(pairingTokens.purpose, "setup"), isNull(pairingTokens.usedAt)));
  return createPairingToken(db, { purpose: "setup", role: "owner" });
}

/** Text block with a terminal QR code, for the server log or the CLI. */
export async function pairingBanner(title: string, path: string, token: string, appUrl?: string) {
  const url = appUrl ? appUrl.replace(/\/$/, "") + path : null;
  const lines = ["", `=== ${title} ===`];
  if (url) {
    lines.push("Scan with your phone's camera, or open:", url, "", await QRCode.toString(url, { type: "terminal", small: true }));
  } else {
    lines.push(
      "Set APP_URL in .env to get a scannable QR code.",
      "For now, open the app on your phone and paste this code:",
      token,
    );
  }
  return lines.join("\n");
}
