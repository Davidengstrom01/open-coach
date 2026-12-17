import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { aiProviders, createDb, healthDays, meals, runMigrations, users, type Db } from "@open-coach/db";
import { buildApp } from "../src/app.js";
import { createPairingToken } from "../src/auth/pairing.js";
import type { CoachContext } from "../src/coach/context.js";
import { LlmError, type RunTurn } from "../src/coach/llm.js";
import { Encryptor } from "../src/lib/crypto.js";

const url = process.env.TEST_DATABASE_URL;
const enc = new Encryptor(Buffer.alloc(32, 3).toString("base64"));

/** A pretend coach: reacts to keywords by calling the real tools. */
let lastCtx: CoachContext | null = null;
let lastText = "";
let lastImage: { mime: string; base64: string } | undefined;
let failNext = false;
const fakeTurn: RunTurn = async (_cfg, ctx, text, exec, image) => {
  lastCtx = ctx;
  lastText = text;
  lastImage = image;
  if (image) {
    await exec("log_meal", { name: "lunch", description: "chicken, rice and broccoli (from photo)", kcal: 620, protein_g: 48 });
    return { text: "That looks like about 150 g chicken and 200 g rice. Logged as an estimate.", inputTokens: 1, outputTokens: 1 };
  }
  if (failNext) {
    failNext = false;
    throw new LlmError("ai_rate_limited");
  }
  if (/lunch/i.test(text)) {
    await exec("log_meal", { name: "lunch", description: "chicken, rice and salad", kcal: 720, protein_g: 45 });
    return { text: "Nice lunch. 1 880 kcal left today.", inputTokens: 100, outputTokens: 20 };
  }
  const w = text.match(/weigh (\d+(\.\d+)?)/);
  if (w) {
    await exec("log_health", { weight_kg: Number(w[1]) });
    return { text: "Weight saved.", inputTokens: 1, outputTokens: 1 };
  }
  if (/knee/i.test(text)) {
    await exec("remember", { content: "Left knee hurts on deep squats", category: "health" });
    return { text: "Noted, I'll keep squats shallow.", inputTokens: 1, outputTokens: 1 };
  }
  if (/bad tool/i.test(text)) {
    const r = await exec("log_water", { ml: -5 });
    return { text: r.isError ? "That didn't work." : "??", inputTokens: 1, outputTokens: 1 };
  }
  return { text: "Hi! What are you training for?", inputTokens: 1, outputTokens: 1 };
};

describe.skipIf(!url)("coach chat (needs TEST_DATABASE_URL)", () => {
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie = "";

  beforeAll(async () => {
    if (!/test/i.test(new URL(url!).pathname)) throw new Error("TEST_DATABASE_URL must name a *test* database");
    db = createDb(url);
    await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await runMigrations(db);
    app = await buildApp({ db, enc, cookieSecure: false, logger: false, runTurn: fakeTurn, listModels: async () => ["claude-haiku-5-5"] });
    const t = await createPairingToken(db, "setup");
    const res = await app.inject({ method: "POST", url: "/api/pair/claim", payload: { token: t.token, displayName: "Me" } });
    cookie = `oc_session=${res.cookies.find((c) => c.name === "oc_session")!.value}`;
  });
  afterAll(async () => {
    await app?.close();
    await db?.pool.end();
  });

  const send = (text: string, tz?: string) => app.inject({ method: "POST", url: "/api/chat", headers: { cookie }, payload: { text, ...(tz && { tz }) } });

  it("asks for an AI before chatting", async () => {
    const res = await send("hello");
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "no_ai" });
    await db.insert(aiProviders).values({ userId: (await db.select().from(users))[0]!.id, kind: "anthropic", label: "Claude", model: "claude-haiku-5-5", apiKeyEnc: enc.encrypt("sk-test"), isDefault: true });
  });

  it("chats, saves the phone's time zone, and starts goal setup for a new user", async () => {
    const res = await send("hello", "Europe/Stockholm");
    expect(res.statusCode).toBe(200);
    expect(res.json().messages.map((m: { role: string }) => m.role)).toEqual(["user", "assistant"]);
    const [u] = await db.select().from(users);
    expect(u!.timezone).toBe("Europe/Stockholm");
    expect(lastCtx!.system.facts).toContain("Active goals: none yet");
    expect(lastCtx!.system.facts).toContain("(Europe/Stockholm)");
  });

  it("logs food with a receipt the user can undo", async () => {
    const res = await send("Lunch: chicken, rice and salad");
    const msgs = res.json().messages;
    expect(msgs.map((m: { role: string }) => m.role)).toEqual(["user", "receipt", "assistant"]);
    expect(msgs[1].text).toBe("Logged lunch · 720 kcal · 45 g protein");
    expect(await db.select().from(meals)).toHaveLength(1);
    expect((await app.inject({ url: "/api/today", headers: { cookie } })).json().diet.kcal).toBe(720);

    const undo = await app.inject({ method: "POST", url: "/api/chat/undo", headers: { cookie }, payload: { auditId: msgs[1].auditId } });
    expect(undo.statusCode).toBe(200);
    expect(await db.select().from(meals)).toHaveLength(0);
    expect((await app.inject({ method: "POST", url: "/api/chat/undo", headers: { cookie }, payload: { auditId: msgs[1].auditId } })).statusCode).toBe(409);

    const hist = (await app.inject({ url: "/api/chat/messages", headers: { cookie } })).json().messages;
    expect(hist.find((m: { auditId?: string }) => m.auditId === msgs[1].auditId).undone).toBe(true);
  });

  it("undo of an update restores the old value", async () => {
    await send("I weigh 75.0");
    const second = (await send("I weigh 74.2")).json().messages;
    expect(Number((await db.select().from(healthDays))[0]!.weightKg)).toBeCloseTo(74.2);
    await app.inject({ method: "POST", url: "/api/chat/undo", headers: { cookie }, payload: { auditId: second[1].auditId } });
    expect(Number((await db.select().from(healthDays))[0]!.weightKg)).toBeCloseTo(75.0);
  });

  it("remembers lasting facts and shows them in every later context", async () => {
    await send("my knee hurts on deep squats");
    await send("hello again");
    expect(lastCtx!.system.facts).toMatch(/Things to remember:\n  - \[.+\] \(health\) Left knee hurts on deep squats/);
  });

  it("sends earlier chat as history, with receipts as short lines", async () => {
    await send("hello once more");
    const h = lastCtx!.history;
    expect(h[0]!.role).toBe("user");
    expect(h.some((t) => t.role === "assistant" && t.text.includes("[Remembered · Left knee hurts on deep squats]"))).toBe(true);
    expect(h.at(-2)!.text).toContain("hello again");
    expect(h.at(-1)!.role).toBe("assistant");
    expect(h.some((t) => t.text.includes("hello once more"))).toBe(false); // the adapter adds the current message
  });

  it("rejects bad tool input without saving anything", async () => {
    const res = await send("bad tool please");
    expect(res.json().messages.at(-1).text).toBe("That didn't work.");
  });

  it("keeps the user's message when the AI fails", async () => {
    failNext = true;
    const res = await send("are you there?");
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe("ai_rate_limited");
    const hist = (await app.inject({ url: "/api/chat/messages", headers: { cookie } })).json().messages;
    expect(hist.at(-1).text).toBe("are you there?");
  });

  it("pages through history", async () => {
    const first = (await app.inject({ url: "/api/chat/messages?limit=3", headers: { cookie } })).json();
    expect(first.messages).toHaveLength(3);
    expect(first.hasMore).toBe(true);
    const older = (await app.inject({ url: `/api/chat/messages?limit=3&before=${first.messages[0].id}`, headers: { cookie } })).json();
    expect(older.messages.at(-1).id).toBeLessThan(first.messages[0].id);
  });

  it("takes a photo, stores it, shows it and logs the meal", async () => {
    // a real (tiny) JPEG header is not needed: the server only checks type and size
    const jpeg = Buffer.alloc(2000, 7).toString("base64");
    const res = await app.inject({ method: "POST", url: "/api/chat", headers: { cookie }, payload: { text: "", image: `data:image/jpeg;base64,${jpeg}` } });
    expect(res.statusCode).toBe(200);
    expect(lastImage).toEqual({ mime: "image/jpeg", base64: jpeg });
    const msgs = res.json().messages;
    expect(msgs.map((m: { role: string }) => m.role)).toEqual(["user", "receipt", "assistant"]);
    expect(msgs[0].imageId).toMatch(/^[0-9a-f-]{36}$/);
    const img = await app.inject({ url: `/api/images/${msgs[0].imageId}`, headers: { cookie } });
    expect(img.headers["content-type"]).toBe("image/jpeg");
    expect(img.rawPayload.length).toBe(2000);
    expect((await app.inject({ url: `/api/images/${msgs[0].imageId}` })).statusCode).toBe(401);
    // later turns know a photo was sent, without resending it
    await send("hello after photo");
    expect(lastCtx!.history.some((h) => h.role === "user" && h.text.includes("[sent a photo]"))).toBe(true);
    expect(lastImage).toBeUndefined();
  });

  it("rejects broken images, and says when the AI can't see photos", async () => {
    const bad = await app.inject({ method: "POST", url: "/api/chat", headers: { cookie }, payload: { text: "x", image: "data:image/gif;base64,AAAA" } });
    expect(bad.statusCode).toBe(400);
    await db.update(aiProviders).set({ kind: "openai_compatible", model: "qwen3:8b", baseUrl: "http://x/v1" });
    const res = await app.inject({ method: "POST", url: "/api/chat", headers: { cookie }, payload: { text: "", image: `data:image/jpeg;base64,${Buffer.alloc(500, 1).toString("base64")}` } });
    expect(res.json()).toEqual({ error: "ai_cant_see_images" });
    await db.update(aiProviders).set({ kind: "anthropic", model: "claude-haiku-5-5", baseUrl: null });
  });

  it("needs sign-in", async () => {
    expect((await app.inject({ method: "POST", url: "/api/chat", payload: { text: "hi" } })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/chat/messages" })).statusCode).toBe(401);
    void eq;
  });

  it("reminds the AI to answer the message itself, without saving the note in the chat", async () => {
    const { FOCUS_NOTE } = await import("../src/coach/turn.js");
    await send("what's a good dinner?");
    expect(lastText).toBe(`what's a good dinner?\n\n${FOCUS_NOTE}`);
    const all = (await app.inject({ url: "/api/chat", headers: { cookie } })).json();
    expect(JSON.stringify(all)).not.toContain("For the coach");
    expect(lastCtx!.system.facts.startsWith("Background facts about the user")).toBe(true);
    expect(lastCtx!.system.rules).toContain("The user's latest message is what matters");
  });
});
