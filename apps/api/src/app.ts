import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import type { Db } from "@open-coach/db";
import type { HealthCheck } from "@open-coach/shared";
import { listModels as realListModels, type ProviderConfig } from "./ai/providers.js";
import { aiRoutes } from "./ai/routes.js";
import { authRoutes } from "./auth/routes.js";
import { runTurn as realRunTurn, type RunTurn } from "./coach/llm.js";
import { chatRoutes } from "./coach/routes.js";
import { dashboardRoutes } from "./dashboards/routes.js";
import { HttpGarminBridge, type GarminBridge } from "./garmin/bridge.js";
import { garminRoutes } from "./garmin/routes.js";
import { foodRoutes } from "./food/routes.js";
import { calendarRoutes } from "./calendar/routes.js";
import { goalRoutes } from "./goals/routes.js";
import { sessionRoutes } from "./dashboards/session.js";
import { exerciseRoutes } from "./exercises/routes.js";
import { friendRoutes } from "./friends/routes.js";
import { configureFriends } from "./friends/friends.js";
import { configureGarmin } from "./garmin/sync.js";
import { Pusher } from "./push/push.js";
import { pushRoutes } from "./push/routes.js";
import type { Encryptor } from "./lib/crypto.js";

export interface AppOptions {
  db: Db;
  enc: Encryptor;
  cookieSecure?: boolean;
  logger?: boolean;
  /** Injected in tests so no real provider is called. */
  listModels?: (cfg: ProviderConfig) => Promise<string[]>;
  /** Injected in tests so no real AI is called. */
  runTurn?: RunTurn;
  /** Injected in tests so nothing is sent to real push services. */
  pusher?: Pusher;
  /** Injected in tests so Garmin is never called. */
  garmin?: GarminBridge;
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

  await authRoutes(app, { db: opts.db, cookieSecure: opts.cookieSecure ?? true });
  await aiRoutes(app, { db: opts.db, enc: opts.enc, listModels: opts.listModels ?? realListModels });
  await chatRoutes(app, { db: opts.db, enc: opts.enc, runTurn: opts.runTurn ?? realRunTurn });
  await dashboardRoutes(app, { db: opts.db });
  await foodRoutes(app, { db: opts.db });
  await calendarRoutes(app, { db: opts.db, enc: opts.enc });
  await goalRoutes(app, { db: opts.db });
  await sessionRoutes(app, { db: opts.db });
  await exerciseRoutes(app, { db: opts.db });
  const garmin = opts.garmin ?? new HttpGarminBridge();
  configureGarmin({ db: opts.db, enc: opts.enc, bridge: garmin });
  await garminRoutes(app, { db: opts.db, enc: opts.enc, bridge: garmin });
  const pusher = opts.pusher ?? new Pusher(opts.db, opts.enc);
  await pushRoutes(app, { db: opts.db, enc: opts.enc, pusher });
  configureFriends({ notify: async (userId, title, body) => void (await pusher.notify(userId, { title, body, url: "/", tag: "friends" })) });
  await friendRoutes(app, { db: opts.db });

  return app;
}
