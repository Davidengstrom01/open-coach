import { count } from "drizzle-orm";
import { createDb, runMigrations, users } from "@open-coach/db";
import { buildApp } from "./app.js";
import { freshSetupToken, pairingBanner } from "./auth/pairing.js";
import { Encryptor } from "./lib/crypto.js";

const db = createDb();
await runMigrations(db);
const enc = new Encryptor(process.env.APP_ENCRYPTION_KEY);

const app = await buildApp({ db, enc, cookieSecure: process.env.COOKIE_SECURE !== "false" });

const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: "0.0.0.0" });

const [row] = await db.select({ n: count() }).from(users);
if ((row?.n ?? 0) === 0) {
  const t = await freshSetupToken(db);
  console.log(await pairingBanner("First run: connect your phone", t.path, t.token, process.env.APP_URL));
  console.log("This code makes the first device the owner. It works once and expires in 7 days.\n");
}
