import Fastify from "fastify";
import { createDb, runMigrations } from "@open-coach/db";
import type { HealthCheck } from "@open-coach/shared";

const db = createDb();
await runMigrations(db);

const app = Fastify({ logger: true });

app.get("/api/health", async (): Promise<HealthCheck> => {
  await db.pool.query("select 1");
  return { ok: true, version: "0.0.0" };
});

const port = Number(process.env.PORT ?? 3000);
app.listen({ port, host: "0.0.0.0" }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
