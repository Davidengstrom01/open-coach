import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CoachContext } from "../src/coach/context.js";
import { runTurn, stripThinking } from "../src/coach/llm.js";
import { TOOLS } from "../src/coach/tools.js";
import { geminiDefaultFirst, listModels } from "../src/ai/providers.js";

/** A local stand-in for the provider APIs: replies from a script and records what it was sent. */
let script: unknown[] = [];
const seen: any[] = [];
let server: Server;
let base = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ url: req.url, body: JSON.parse(body || "{}") });
      const next = script.shift();
      res.writeHead(next ? 200 : 500, { "content-type": "application/json" });
      res.end(JSON.stringify(next ?? { error: "no more script" }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const ctx = {
  tool: {} as CoachContext["tool"],
  system: { rules: "RULES", facts: "FACTS" },
  history: [
    { role: "user", text: "earlier question" },
    { role: "assistant", text: "earlier answer" },
  ],
  tools: TOOLS,
} as CoachContext;

const exec = async (name: string, input: unknown) => ({ content: JSON.stringify({ ok: true, name, input }) });

describe("Claude adapter", () => {
  it("runs the tool loop and returns the text", async () => {
    seen.length = 0;
    const usage = { input_tokens: 10, output_tokens: 5 };
    script = [
      { id: "m1", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "tool_use", usage, content: [
        { type: "thinking", thinking: "", signature: "sig" },
        { type: "text", text: "Logging that." },
        { type: "tool_use", id: "tu_1", name: "log_water", input: { ml: 500 } },
      ] },
      { id: "m2", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "end_turn", usage, content: [{ type: "text", text: "Done, 500 ml." }] },
    ];
    const r = await runTurn({ kind: "anthropic", model: "claude-haiku-5-5", apiKey: "sk-test", baseUrl: base }, ctx, "I drank 500 ml", exec);
    expect(r).toEqual({ text: "Logging that.\n\nDone, 500 ml.", inputTokens: 20, outputTokens: 10 });

    const first = seen[0].body;
    expect(first.model).toBe("claude-haiku-5-5");
    expect(first.output_config).toEqual({ effort: "low" });
    expect(first.system[0]).toEqual({ type: "text", text: "RULES", cache_control: { type: "ephemeral" } });
    expect(first.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(first.tools.find((t: any) => t.name === "log_meal").input_schema.required).toEqual(["description"]);

    const second = seen[1].body;
    expect(second.messages[3].content[0].type).toBe("thinking"); // whole response sent back, thinking included
    expect(second.messages[4].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "tu_1" });
  });

  it("leaves out effort for older models", async () => {
    seen.length = 0;
    script = [{ id: "m", type: "message", role: "assistant", model: "x", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: "ok" }] }];
    await runTurn({ kind: "anthropic", model: "claude-haiku-4-5", apiKey: "k", baseUrl: base }, ctx, "hi", exec);
    expect(seen[0].body.output_config).toBeUndefined();
  });
});

describe("OpenAI-compatible adapter (ChatGPT, Ollama)", () => {
  it("runs the tool loop with function calls", async () => {
    seen.length = 0;
    script = [
      { id: "c1", object: "chat.completion", created: 0, model: "qwen2.5:7b", choices: [{ index: 0, finish_reason: "tool_calls", message: {
        role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "log_water", arguments: "{\"ml\":250}" } }],
      } }], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } },
      { id: "c2", object: "chat.completion", created: 0, model: "qwen2.5:7b", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Logged 250 ml." } }], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } },
    ];
    const r = await runTurn({ kind: "openai_compatible", model: "qwen2.5:7b", baseUrl: `${base}/v1` }, ctx, "glass of water", exec);
    expect(r).toEqual({ text: "Logged 250 ml.", inputTokens: 14, outputTokens: 6 });
    expect(seen[0].url).toBe("/v1/chat/completions");
    expect(seen[0].body.messages[0]).toEqual({ role: "system", content: "RULES\n\nFACTS" });
    expect(seen[0].body.tools[0].type).toBe("function");
    const toolMsg = seen[1].body.messages.at(-1);
    expect(toolMsg).toMatchObject({ role: "tool", tool_call_id: "call_1" });
    expect(JSON.parse(toolMsg.content).input).toEqual({ ml: 250 });
  });
});

describe("local reasoning models", () => {
  it("hides <think> blocks from the reply", () => {
    expect(stripThinking("<think>The user wants water logged.</think>\n\nLogged 250 ml.")).toBe("Logged 250 ml.");
    expect(stripThinking("<think>cut off mid-thought")).toBe("");
    expect(stripThinking("Plain answer")).toBe("Plain answer");
  });
});

describe("Gemini (OpenAI-compatible endpoint)", () => {
  it("lists only chat models, the ones that answer first", async () => {
    seen.length = 0;
    const reply = { id: "p", object: "chat.completion", created: 0, model: "x", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "OK" } }] };
    script = [
      {
        object: "list",
        data: ["models/gemini-2.0-flash", "models/gemini-2.5-flash", "models/gemini-2.5-flash-lite", "models/gemini-2.5-pro", "models/gemini-3.0-flash-preview", "models/text-embedding-004", "models/gemini-embedding-001", "models/imagen-4.0-generate", "models/gemini-2.5-flash-preview-tts"].map((id) => ({ id, object: "model", created: 0, owned_by: "google" })),
      },
    ];
    // probes, in order: 3.0-flash (fails), 2.5-flash (ok), 2.0-flash (ok), 2.5-flash-lite (ok), 3.0-flash-preview (ok)
    script.push({ error: "gone" } as never, reply, reply, reply, reply);
    const models = await listModels({ kind: "gemini", apiKey: "AIza-test", baseUrl: base });
    expect(models[0]).not.toBe("gemini-3.0-flash-preview".replace("-preview", ""));
    expect(models.slice(0, 4).every((m) => /flash/.test(m))).toBe(true);
    expect(models).not.toContain("text-embedding-004");
    expect(models).not.toContain("gemini-embedding-001");
    expect(models).not.toContain("gemini-2.5-flash-preview-tts");
    expect(models).toContain("gemini-2.5-pro");
    expect(seen[0].url).toBe("/models");
  });

  it("tries newest stable Flash models first, Pro and previews last", () => {
    expect(geminiDefaultFirst(["gemini-2.5-pro", "gemini-3.0-flash-preview", "gemini-3.0-flash", "gemini-3.5-flash-lite"])).toEqual(["gemini-3.5-flash-lite", "gemini-3.0-flash", "gemini-3.0-flash-preview", "gemini-2.5-pro"]);
  });

  it("chats with tools and asks for no long thinking", async () => {
    seen.length = 0;
    script = [
      { id: "g1", object: "chat.completion", created: 0, model: "gemini-2.5-flash", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Sure!" } }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } },
    ];
    const r = await runTurn({ kind: "gemini", model: "gemini-2.5-flash", apiKey: "AIza-test", baseUrl: base }, ctx, "hi", exec);
    expect(r.text).toBe("Sure!");
    expect(seen[0].url).toBe("/chat/completions");
    expect(seen[0].body.reasoning_effort).toBe("none");
    expect(seen[0].body.tools.length).toBeGreaterThan(10);
  });
});

describe("provider errors", () => {
  it("says when the account is out of credits", async () => {
    script = []; // the mock answers 500 when the script is empty, so set a 402 by hand below
    const { LlmError } = await import("../src/coach/llm.js");
    const srv = createServer((_q, r) => {
      r.writeHead(402, { "content-type": "application/json" });
      r.end(JSON.stringify([{ error: { code: 402, message: "Your prepayment credits are depleted." } }]));
    });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const err = await runTurn({ kind: "gemini", model: "gemini-2.5-flash", apiKey: "k", baseUrl: url }, ctx, "hi", exec).catch((e) => e);
    srv.close();
    expect(err).toBeInstanceOf(LlmError);
    expect(err.code).toBe("ai_no_credits");
  });
});

describe("photos", () => {
  const image = { mime: "image/jpeg" as const, base64: Buffer.from("fake-jpeg-bytes").toString("base64") };
  it("Claude gets the photo as an image block before the text", async () => {
    seen.length = 0;
    script = [{ id: "m", type: "message", role: "assistant", model: "x", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: "Looks like chicken and rice." }] }];
    await runTurn({ kind: "anthropic", model: "claude-haiku-5-5", apiKey: "k", baseUrl: base }, ctx, "lunch", exec, image);
    const last = seen[0].body.messages.at(-1);
    expect(last.content[0]).toEqual({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: image.base64 } });
    expect(last.content[1]).toEqual({ type: "text", text: "lunch" });
  });
  it("OpenAI-compatible APIs (Gemini) get it as an image_url data URL", async () => {
    seen.length = 0;
    script = [{ id: "c", object: "chat.completion", created: 0, model: "g", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }] }];
    await runTurn({ kind: "gemini", model: "gemini-3.5-flash-lite", apiKey: "k", baseUrl: base }, ctx, "lunch", exec, image);
    const last = seen[0].body.messages.at(-1);
    expect(last.content[1]).toEqual({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${image.base64}` } });
  });
  it("knows which local models can see", async () => {
    const { canSeeImages } = await import("../src/coach/llm.js");
    expect(canSeeImages({ kind: "openai_compatible", model: "qwen3:8b" })).toBe(false);
    expect(canSeeImages({ kind: "openai_compatible", model: "qwen2.5vl:7b" })).toBe(true);
    expect(canSeeImages({ kind: "openai_compatible", model: "gemma3:4b" })).toBe(true);
    expect(canSeeImages({ kind: "gemini", model: "gemini-3.5-flash-lite" })).toBe(true);
  });
});
