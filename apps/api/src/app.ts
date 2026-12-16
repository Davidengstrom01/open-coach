import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import type { Db } from "@open-coach/db";
import type { HealthCheck } from "@open-coach/shared";
import { authRoutes, type AuthDeps } from "./auth/routes.js";
import type { Encryptor } from "./lib/crypto.js";

export interface AppOptions {
  db: Db;
  enc: Encryptor;
  setupCode: AuthDeps["setupCode"];
  clearSetupCode: AuthDeps["clearSetupCode"];
  cookieSecure?: boolean;
  logger?: boolean;
}

export async function buildApp(opts: AppOptions) {
  const app = Fastify({ logger: opts.logger ?? true, trustProxy: true });

  await app.register(cookie);
  await app.register(rateLimit, { global: false });

  // Reject cross-site state-changing requests (CSRF), on top of SameSite=Lax cookies.
  app.addHook("onRequest", async (req, reply) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return;
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.host) return reply.code(403).send({ error: "bad_origin" });
  });

  app.get("/api/health", async (): Promise<HealthCheck> => {
    await opts.db.pool.query("select 1");
    return { ok: true, version: "0.0.0" };
  });

  await authRoutes(app, {
    db: opts.db,
    enc: opts.enc,
    setupCode: opts.setupCode,
    clearSetupCode: opts.clearSetupCode,
    cookieSecure: opts.cookieSecure ?? true,
  });

  return app;
}
