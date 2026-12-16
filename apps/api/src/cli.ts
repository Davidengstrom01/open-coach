/**
 * Server-side commands. Having shell access to the server is what proves it's yours.
 *   node dist/cli.js pair   Print a 15-minute QR code to sign your phone in again
 *                           (new phone, or the app lost its sign-in). Signs out the old phone.
 */
import { count } from "drizzle-orm";
import { createDb, users } from "@open-coach/db";
import { createPairingToken, pairingBanner } from "./auth/pairing.js";

const [cmd] = process.argv.slice(2);
const db = createDb();

try {
  if (cmd !== "pair") {
    console.log("Usage: node dist/cli.js pair");
    process.exitCode = 1;
  } else {
    const [row] = await db.select({ n: count() }).from(users);
    const first = (row?.n ?? 0) === 0;
    const t = await createPairingToken(db, first ? "setup" : "recovery");
    console.log(await pairingBanner(first ? "Connect your phone" : "Sign your phone in again", t.path, t.token, process.env.APP_URL));
    console.log(first ? "Works once, expires in 7 days.\n" : "Works once, expires in 15 minutes. Your old phone will be signed out.\n");
  }
} finally {
  await db.pool.end();
}
