import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { aiProviders, createDb, runMigrations, type Db } from "@open-coach/db";
import { buildApp } from "../src/app.js";
import { createPairingToken } from "../src/auth/pairing.js";
import { ProviderCheckError, type ProviderConfig } from "../src/ai/providers.js";
import { Encryptor } from "../src/lib/crypto.js";

const url = process.env.TEST_DATABASE_URL;
const GOOD_KEY = "sk-ant-test-key-1234";

/** Fake provider: one valid key, models with the default first. */
async function fakeListModels(cfg: ProviderConfig) {
  if (cfg.kind === "openai_compatible") {
    if (cfg.baseUrl?.includes("down")) throw new ProviderCheckError("unreachable");
    return ["llama3.1:8b"];
  }
  if (cfg.apiKey !== GOOD_KEY) throw new ProviderCheckError("bad_key");
  return ["claude-haiku-5-5", "claude-sonnet-5-5"];
}

describe.skipIf(!url)("AI provider setup (needs TEST_DATABASE_URL)", () => {
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie = "";

  beforeAll(async () => {
    if (!/test/i.test(new URL(url!).pathname)) throw new Error("TEST_DATABASE_URL must name a *test* database");
    db = createDb(url);
    await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await runMigrations(db);
    app = await buildApp({
      db,
      enc: new Encryptor(Buffer.alloc(32, 2).toString("base64")),
      cookieSecure: false,
      logger: false,
      listModels: fakeListModels,
    });
    const t = await createPairingToken(db, "setup");
    const res = await app.inject({ method: "POST", url: "/api/pair/claim", payload: { token: t.token, displayName: "Me" } });
    cookie = `oc_session=${res.cookies.find((c) => c.name === "oc_session")!.value}`;
  });
  afterAll(async () => {
    await app?.close();
    await db?.pool.end();
  });

  const call = (method: "GET" | "POST" | "PUT", path: string, payload?: object, auth = true) =>
    app.inject({ method, url: path, payload, headers: auth ? { cookie } : {} });

  it("needs sign-in", async () => {
    expect((await call("GET", "/api/ai/status", undefined, false)).statusCode).toBe(401);
    expect((await call("POST", "/api/ai/check", { kind: "anthropic", apiKey: GOOD_KEY }, false)).statusCode).toBe(401);
  });

  it("starts unconfigured", async () => {
    expect((await call("GET", "/api/ai/status")).json()).toEqual({ configured: false, sharing: true });
  });

  it("checks a key and lists models, default first", async () => {
    const ok = await call("POST", "/api/ai/check", { kind: "anthropic", apiKey: GOOD_KEY });
    expect(ok.json()).toEqual({ models: ["claude-haiku-5-5", "claude-sonnet-5-5"] });
    const bad = await call("POST", "/api/ai/check", { kind: "anthropic", apiKey: "sk-wrong" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: "bad_key" });
    expect((await call("POST", "/api/ai/check", { kind: "openai" })).json()).toEqual({ error: "key_required" });
    expect((await call("POST", "/api/ai/check", { kind: "openai_compatible" })).json()).toEqual({ error: "base_url_required" });
    expect((await call("POST", "/api/ai/check", { kind: "openai_compatible", baseUrl: "http://down:11434/v1" })).json()).toEqual({ error: "unreachable" });
  });

  it("saves the provider with the key encrypted and never returns it", async () => {
    const res = await call("PUT", "/api/ai/provider", { kind: "anthropic", apiKey: GOOD_KEY, model: "claude-haiku-5-5" });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(GOOD_KEY);
    expect(res.json()).toEqual({
      configured: true,
      sharing: true,
      provider: { kind: "anthropic", label: "Claude (Anthropic)", model: "claude-haiku-5-5", baseUrl: null, keyHint: "…1234", sharedBy: null },
    });
    const [row] = await db.select().from(aiProviders);
    expect(row!.apiKeyEnc).toBeTruthy();
    expect(row!.apiKeyEnc).not.toContain(GOOD_KEY);
    expect((await call("GET", "/api/ai/status")).body).not.toContain(GOOD_KEY);
  });

  it("refuses a model the provider doesn't have, and keeps the old setup", async () => {
    const res = await call("PUT", "/api/ai/provider", { kind: "anthropic", apiKey: GOOD_KEY, model: "made-up-model" });
    expect(res.json()).toEqual({ error: "unknown_model" });
    expect((await call("GET", "/api/ai/status")).json().provider.model).toBe("claude-haiku-5-5");
  });

  it("offers Ollama on this server only when it's set up", async () => {
    expect((await call("GET", "/api/ai/options")).json()).toEqual({ ollama: null });
  });

  it("switching to a local model replaces the provider (one AI at a time)", async () => {
    const res = await call("PUT", "/api/ai/provider", { kind: "openai_compatible", baseUrl: "http://localhost:11434/v1", model: "llama3.1:8b" });
    expect(res.json().provider).toMatchObject({ kind: "openai_compatible", model: "llama3.1:8b", keyHint: null });
    expect(await db.select().from(aiProviders)).toHaveLength(1);
  });
});
