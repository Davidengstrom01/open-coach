import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";

export type ProviderKind = "anthropic" | "openai" | "openai_compatible" | "gemini";

/** Google's OpenAI-compatible endpoint for Gemini. */
export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";

export interface ProviderConfig {
  kind: ProviderKind;
  apiKey?: string;
  /** Only for openai_compatible (e.g. http://localhost:11434/v1 for Ollama). */
  baseUrl?: string;
}

/** Small, cheap models are enough for logging and coaching; pick a bigger one in settings if wanted. */
export const DEFAULT_MODEL: Partial<Record<ProviderKind, string>> = {
  anthropic: "claude-haiku-5-5",
};

/** Ollama running next to the app (docker profile "ollama"), if enabled. */
export function localOllama() {
  const baseUrl = process.env.OLLAMA_URL;
  return baseUrl ? { baseUrl, model: process.env.OLLAMA_MODEL || null } : null;
}

export const PROVIDER_LABEL: Record<ProviderKind, string> = {
  anthropic: "Claude (Anthropic)",
  openai: "ChatGPT (OpenAI)",
  openai_compatible: "Local or other (OpenAI-compatible)",
  gemini: "Gemini (Google)",
};

export class ProviderCheckError extends Error {
  constructor(public code: "bad_key" | "unreachable" | "no_models" | "provider_error") {
    super(code);
  }
}

const CHECK_TIMEOUT_MS = 15_000;

/** Gemini's list also has embedding, image, video and speech models; ids come as "models/…". */
const GEMINI_NOT_CHAT = /(embedding|imagen|veo|tts|aqa|image|audio|live|learnlm|robotics|computer-use)/i;

/** Rough order before probing: newest stable Flash-family first, previews and Pro last. */
export function geminiDefaultFirst(ids: string[]): string[] {
  const score = (id: string) => {
    const v = Number(/gemini-(\d+(?:\.\d+)?)/.exec(id)?.[1] ?? 0);
    return (/flash/.test(id) ? 1000 : 0) + (/preview|exp|latest/.test(id) ? 0 : 100) + v;
  };
  return [...ids].sort((a, b) => score(b) - score(a) || a.localeCompare(b));
}

const PROBE_TIMEOUT_MS = 12_000;
const FAST_MS = 6_000;

/**
 * Google retires models for new users, overloads others and keeps some off the free tier, while
 * still listing them all. So try the likely candidates with a tiny request and put the ones that
 * answer quickly first, fastest first. Costs a handful of small requests per check.
 */
export async function probeGemini(client: OpenAI, ids: string[], max = 8): Promise<string[]> {
  const candidates = ids.filter((id) => /flash/.test(id) && !/omni|transcribe|live/.test(id)).slice(0, max);
  const timed = await Promise.all(
    candidates.map(async (model) => {
      const t = Date.now();
      try {
        await client.chat.completions.create({ model, messages: [{ role: "user", content: "Say OK" }], max_tokens: 5 }, { timeout: PROBE_TIMEOUT_MS, maxRetries: 0 });
        return { model, ms: Date.now() - t };
      } catch {
        return { model, ms: Infinity };
      }
    }),
  );
  const fast = timed.filter((x) => x.ms <= FAST_MS).sort((a, b) => a.ms - b.ms).map((x) => x.model);
  const slow = timed.filter((x) => x.ms > FAST_MS && Number.isFinite(x.ms)).sort((a, b) => a.ms - b.ms).map((x) => x.model);
  const rest = ids.filter((id) => !fast.includes(id) && !slow.includes(id));
  return [...fast, ...slow, ...rest];
}

/** OpenAI's list includes embedding, audio and image models the coach can't chat with. */
const NOT_CHAT = /(embed|tts|whisper|dall-e|davinci|babbage|moderation|image|audio|realtime|transcribe|search|computer-use)/i;

/**
 * Checks the key (and address) by listing the provider's models: free, and it tells us what to offer.
 * Returns model ids, best default first.
 */
export async function listModels(cfg: ProviderConfig): Promise<string[]> {
  try {
    if (cfg.kind === "anthropic") {
      const client = new Anthropic({ apiKey: cfg.apiKey, timeout: CHECK_TIMEOUT_MS, maxRetries: 0 });
      const ids: string[] = [];
      for await (const m of client.models.list({ limit: 100 })) ids.push(m.id);
      return withDefaultFirst(ids, DEFAULT_MODEL.anthropic);
    }
    const client = new OpenAI({
      apiKey: cfg.apiKey || "not-needed", // local servers usually ignore the key
      baseURL: cfg.kind === "openai_compatible" ? cfg.baseUrl : cfg.kind === "gemini" ? (cfg.baseUrl ?? GEMINI_BASE_URL) : undefined,
      timeout: CHECK_TIMEOUT_MS,
      maxRetries: 0,
    });
    const ids: string[] = [];
    for await (const m of client.models.list()) ids.push(m.id);
    if (cfg.kind === "gemini") {
      const gem = [...new Set(ids.map((id) => id.replace(/^models\//, "")))].filter((id) => /^gemini/.test(id) && !GEMINI_NOT_CHAT.test(id));
      if (!gem.length) throw new ProviderCheckError("no_models");
      return probeGemini(client, geminiDefaultFirst(gem));
    }
    const chat = (cfg.kind === "openai" ? ids.filter((id) => !NOT_CHAT.test(id)) : ids).sort();
    if (!chat.length) throw new ProviderCheckError("no_models");
    const ollama = localOllama();
    const preferred = ollama && cfg.baseUrl === ollama.baseUrl ? ollama.model ?? undefined : undefined;
    return withDefaultFirst(chat, preferred);
  } catch (err) {
    throw toCheckError(err);
  }
}

function withDefaultFirst(ids: string[], preferred?: string) {
  if (!ids.length) throw new ProviderCheckError("no_models");
  return preferred && ids.includes(preferred) ? [preferred, ...ids.filter((i) => i !== preferred)] : ids;
}

function toCheckError(err: unknown): ProviderCheckError {
  if (err instanceof ProviderCheckError) return err;
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) return new ProviderCheckError("bad_key");
  if (err instanceof OpenAI.AuthenticationError || err instanceof OpenAI.PermissionDeniedError) return new ProviderCheckError("bad_key");
  if (err instanceof Anthropic.APIConnectionError || err instanceof OpenAI.APIConnectionError) return new ProviderCheckError("unreachable");
  return new ProviderCheckError("provider_error");
}
