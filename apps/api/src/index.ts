import { count } from "drizzle-orm";
import { createDb, runMigrations, users } from "@open-coach/db";
import { buildApp } from "./app.js";
import { Encryptor, randomToken } from "./lib/crypto.js";

const db = createDb();
await runMigrations(db);
const enc = new Encryptor(process.env.APP_ENCRYPTION_KEY);

const [row] = await db.select({ n: count() }).from(users);
let setupCode: string | null = (row?.n ?? 0) === 0 ? randomToken(9) : null;

const app = await buildApp({
  db,
  enc,
  setupCode: () => setupCode,
  clearSetupCode: () => {
    setupCode = null;
  },
  cookieSecure: process.env.COOKIE_SECURE !== "false",
});

if (setupCode) {
  app.log.warn(`No account yet. Open the app and enter this one-time setup code: ${setupCode}`);
}

const port = Number(process.env.PORT ?? 3000);
app.listen({ port, host: "0.0.0.0" }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
