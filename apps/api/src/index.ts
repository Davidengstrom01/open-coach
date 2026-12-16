import Fastify from "fastify";
import type { HealthCheck } from "@open-coach/shared";

const app = Fastify({ logger: true });

app.get("/api/health", async (): Promise<HealthCheck> => ({ ok: true, version: "0.0.0" }));

const port = Number(process.env.PORT ?? 3000);
app.listen({ port, host: "0.0.0.0" }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
