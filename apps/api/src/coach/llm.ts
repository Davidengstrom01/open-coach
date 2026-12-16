import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { GEMINI_BASE_URL, type ProviderKind } from "../ai/providers.js";
import type { CoachContext } from "./context.js";

export interface LlmConfig {
  kind: ProviderKind;
  model: string;
  apiKey?: string | null;
  baseUrl?: string | null;
}

export interface ToolCallResult {
  content: string;
  isError?: boolean;
}

export type ExecuteTool = (name: string, input: unknown) => Promise<ToolCallResult>;

export interface TurnResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

/** A photo sent with the user's message (already shrunk on the phone). */
export interface TurnImage {
  mime: "image/jpeg" | "image/png" | "image/webp";
  base64: string;
}

export type RunTurn = (cfg: LlmConfig, ctx: CoachContext, userText: string, exec: ExecuteTool, image?: TurnImage) => Promise<TurnResult>;

/** Hosted models see images; local ones only if they are vision models. */
export function canSeeImages(cfg: Pick<LlmConfig, "kind" | "model">): boolean {
  if (cfg.kind !== "openai_compatible") return true;
  return /(vl\b|-vl|vision|llava|gemma-?3|minicpm-v|moondream|pixtral|qwen2\.5vl|qwen3-vl|llama3\.2-vision|granite.*vision)/i.test(cfg.model);
}

export class LlmError extends Error {
  constructor(public code: "ai_bad_key" | "ai_no_credits" | "ai_model_unavailable" | "ai_rate_limited" | "ai_unreachable" | "ai_error", detail?: string) {
    super(detail ?? code);
  }
}

/** Most tool calls in one reply; stops runaway loops. */
const MAX_STEPS = 8;
const TIMEOUT_MS = 120_000;

/** Effort is understood by current Claude models only; older ones reject it. */
const supportsEffort = (model: string) => /^claude-(opus|sonnet|haiku|fable|mythos)-(5|4-[678])/.test(model) && !model.startsWith("claude-haiku-4");

export const runTurn: RunTurn = async (cfg, ctx, userText, exec, image) => {
  try {
    return cfg.kind === "anthropic" ? await runAnthropic(cfg, ctx, userText, exec, image) : await runOpenAI(cfg, ctx, userText, exec, image);
  } catch (err) {
    throw toLlmError(err);
  }
};

async function runAnthropic(cfg: LlmConfig, ctx: CoachContext, userText: string, exec: ExecuteTool, image?: TurnImage): Promise<TurnResult> {
  const client = new Anthropic({ apiKey: cfg.apiKey ?? undefined, baseURL: cfg.baseUrl ?? undefined, timeout: TIMEOUT_MS });
  const tools: Anthropic.Tool[] = ctx.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }));
  // Tools and rules never change, so they are cached; today's facts come after the breakpoint.
  const system: Anthropic.TextBlockParam[] = [
    { type: "text", text: ctx.system.rules, cache_control: { type: "ephemeral" } },
    { type: "text", text: ctx.system.facts },
  ];
  const current: Anthropic.MessageParam = image
    ? { role: "user", content: [{ type: "image", source: { type: "base64", media_type: image.mime, data: image.base64 } }, { type: "text", text: userText }] }
    : { role: "user", content: userText };
  const messages: Anthropic.MessageParam[] = [...ctx.history.map((h) => ({ role: h.role, content: h.text })), current];

  const texts: string[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  for (let step = 0; step < MAX_STEPS; step++) {
    const res = await client.messages.create({
      model: cfg.model,
      max_tokens: 16000,
      system,
      ...(tools.length && { tools }),
      messages,
      ...(supportsEffort(cfg.model) && { output_config: { effort: "low" as const } }),
    });
    inputTokens += res.usage.input_tokens + (res.usage.cache_read_input_tokens ?? 0) + (res.usage.cache_creation_input_tokens ?? 0);
    outputTokens += res.usage.output_tokens;
    if (res.stop_reason === "refusal") {
      texts.push("I can't help with that one.");
      break;
    }
    // Append the whole response (thinking blocks included) so the next step continues correctly.
    messages.push({ role: "assistant", content: res.content });
    for (const b of res.content) if (b.type === "text" && b.text.trim()) texts.push(b.text.trim());
    const uses = res.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    if (res.stop_reason !== "tool_use" || !uses.length) break;
    const results = await Promise.all(
      uses.map(async (u): Promise<Anthropic.ToolResultBlockParam> => {
        const r = await exec(u.name, u.input);
        return { type: "tool_result", tool_use_id: u.id, content: r.content, ...(r.isError && { is_error: true }) };
      }),
    );
    messages.push({ role: "user", content: results });
    if (step === MAX_STEPS - 1) texts.push("(I stopped there; ask me to continue if something is missing.)");
  }
  return { text: texts.join("\n\n"), inputTokens, outputTokens };
}

async function runOpenAI(cfg: LlmConfig, ctx: CoachContext, userText: string, exec: ExecuteTool, image?: TurnImage): Promise<TurnResult> {
  const client = new OpenAI({
    apiKey: cfg.apiKey || "not-needed",
    baseURL: cfg.kind === "openai_compatible" ? (cfg.baseUrl ?? undefined) : cfg.kind === "gemini" ? (cfg.baseUrl ?? GEMINI_BASE_URL) : undefined,
    timeout: TIMEOUT_MS,
  });
  const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = ctx.tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: "system", content: `${ctx.system.rules}\n\n${ctx.system.facts}` },
    ...ctx.history.map((h) => ({ role: h.role, content: h.text })),
    image
      ? { role: "user", content: [{ type: "text", text: userText }, { type: "image_url", image_url: { url: `data:${image.mime};base64,${image.base64}` } }] }
      : { role: "user", content: userText },
  ];

  const texts: string[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  for (let step = 0; step < MAX_STEPS; step++) {
    const res = await createCompletion(client, cfg, { model: cfg.model, messages, ...(tools.length && { tools }) });
    inputTokens += res.usage?.prompt_tokens ?? 0;
    outputTokens += res.usage?.completion_tokens ?? 0;
    const msg = res.choices[0]?.message;
    if (!msg) break;
    const visible = stripThinking(msg.content ?? "");
    if (visible) texts.push(visible);
    const calls = (msg.tool_calls ?? []).filter((c) => c.type === "function");
    messages.push({ role: "assistant", content: msg.content ?? "", ...(calls.length && { tool_calls: calls }) });
    if (!calls.length) break;
    for (const c of calls) {
      let r: ToolCallResult;
      try {
        r = await exec(c.function.name, JSON.parse(c.function.arguments || "{}"));
      } catch {
        r = { content: JSON.stringify({ error: "Arguments were not valid JSON." }), isError: true };
      }
      messages.push({ role: "tool", tool_call_id: c.id, content: r.content });
    }
    if (step === MAX_STEPS - 1) texts.push("(I stopped there; ask me to continue if something is missing.)");
  }
  return { text: texts.join("\n\n"), inputTokens, outputTokens };
}

/** Servers that rejected reasoning_effort (not every OpenAI-compatible server knows it). */
const noReasoningParam = new Set<string>();

/**
 * Local models (Ollama) think at length before answering, which makes a reply take minutes on a
 * small GPU. Ask for no thinking; if the server doesn't know the setting, retry once without it.
 */
async function createCompletion(client: OpenAI, cfg: LlmConfig, body: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming) {
  const key = cfg.baseUrl ?? "";
  if ((cfg.kind !== "openai_compatible" && cfg.kind !== "gemini") || noReasoningParam.has(`${cfg.kind}:${key}:${cfg.model}`)) return client.chat.completions.create(body);
  try {
    return await client.chat.completions.create({ ...body, reasoning_effort: "none" as OpenAI.ReasoningEffort });
  } catch (err) {
    if (err instanceof OpenAI.BadRequestError) {
      noReasoningParam.add(`${cfg.kind}:${key}:${cfg.model}`);
      return client.chat.completions.create(body);
    }
    throw err;
  }
}

/** Local reasoning models (Qwen3, DeepSeek-R1) can put their thinking in <think> tags: keep it out of the chat. */
export function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?(<\/think>|$)/g, "").trim();
}

function toLlmError(err: unknown): Error {
  if (err instanceof LlmError) return err;
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) return new LlmError("ai_bad_key");
  if (err instanceof OpenAI.AuthenticationError || err instanceof OpenAI.PermissionDeniedError) return new LlmError("ai_bad_key");
  // Out of credits: Gemini/OpenAI answer 402 or a quota message, Anthropic a 400 about the credit balance.
  const status = (err as { status?: number }).status;
  const message = (err as Error).message ?? "";
  if ((err instanceof Anthropic.APIError || err instanceof OpenAI.APIError) && (status === 402 || /credit balance is too low|credits are depleted|insufficient_quota|billing/i.test(message))) {
    return new LlmError("ai_no_credits", message);
  }
  if ((err instanceof Anthropic.NotFoundError || err instanceof OpenAI.NotFoundError) && /model/i.test(message)) return new LlmError("ai_model_unavailable", message);
  if (err instanceof Anthropic.RateLimitError || err instanceof OpenAI.RateLimitError) return new LlmError("ai_rate_limited");
  if (err instanceof Anthropic.APIConnectionError || err instanceof OpenAI.APIConnectionError) return new LlmError("ai_unreachable");
  if (err instanceof Anthropic.APIError || err instanceof OpenAI.APIError) return new LlmError("ai_error", (err as Error).message);
  return err as Error;
}
