/**
 * Server-side commands. Having shell access to the server is what makes you the owner.
 *   node dist/cli.js pair [name]   Print a 15-minute QR code that signs a device in
 *                                  as the owner, or as the user with that name.
 */
import { eq } from "drizzle-orm";
import { createDb, users } from "@open-coach/db";
import { createPairingToken, pairingBanner } from "./auth/pairing.js";

const [cmd, ...args] = process.argv.slice(2);
const db = createDb();

try {
  if (cmd !== "pair") {
    console.log("Usage: node dist/cli.js pair [name]");
    process.exitCode = 1;
  } else {
    const name = args.join(" ").trim();
    const [user] = name
      ? await db.select().from(users).where(eq(users.displayName, name))
      : await db.select().from(users).where(eq(users.role, "owner"));
    if (!user) {
      console.log(name ? `No user named "${name}".` : "No owner yet: restart the server to get the first-run code.");
      process.exitCode = 1;
    } else {
      const t = await createPairingToken(db, { purpose: "recovery", userId: user.id });
      console.log(await pairingBanner(`Sign a device in as ${user.displayName}`, t.path, t.token, process.env.APP_URL));
      console.log("Works once, expires in 15 minutes.\n");
    }
  }
} finally {
  await db.pool.end();
}
