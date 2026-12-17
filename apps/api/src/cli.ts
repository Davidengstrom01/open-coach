/**
 * Server-side commands. Having shell access to the server is what proves it's yours.
 *   node dist/cli.js pair [name]   Print a 15-minute QR code to sign someone's phone in again
 *                                  (new phone, or the app lost its sign-in). Signs out their old phone.
 *                                  With no users yet, prints the setup code for the owner instead.
 *   node dist/cli.js users         List everyone on this server.
 */
import { asc, ilike } from "drizzle-orm";
import { createDb, users } from "@open-coach/db";
import { createPairingToken, pairingBanner } from "./auth/pairing.js";

const [cmd, ...rest] = process.argv.slice(2);
const name = rest.join(" ").trim();
const db = createDb();

try {
  const all = await db.select().from(users).orderBy(asc(users.createdAt));
  if (cmd === "users") {
    if (!all.length) console.log("No users yet. Run `pair` to set up the owner.");
    for (const u of all) console.log(`${u.displayName}${u.role === "owner" ? " (owner)" : ""} · joined ${u.createdAt.toISOString().slice(0, 10)}`);
  } else if (cmd === "pair") {
    if (!all.length) {
      const t = await createPairingToken(db, "setup");
      console.log(await pairingBanner("Connect your phone", t.path, t.token, process.env.APP_URL));
      console.log("Works once, expires in 7 days.\n");
    } else {
      const matches = name ? await db.select().from(users).where(ilike(users.displayName, name.replace(/[%_\\]/g, "\\$&"))) : all.length === 1 ? all : [];
      if (matches.length !== 1) {
        console.log(name ? `No single user called "${name}".` : "Several people use this server: say whose phone.");
        console.log("Usage: node dist/cli.js pair <name>\nUsers:");
        for (const u of all) console.log(`  ${u.displayName}${u.role === "owner" ? " (owner)" : ""}`);
        process.exitCode = 1;
      } else {
        const u = matches[0]!;
        const t = await createPairingToken(db, "recovery", { forUserId: u.id });
        console.log(await pairingBanner(`Sign ${u.displayName}'s phone in again`, t.path, t.token, process.env.APP_URL));
        console.log(`Works once, expires in 15 minutes. ${u.displayName}'s old phone will be signed out.\n`);
      }
    }
  } else {
    console.log("Usage: node dist/cli.js pair [name] | users");
    process.exitCode = 1;
  }
} finally {
  await db.pool.end();
}
