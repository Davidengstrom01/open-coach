import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";

export type ProviderKind = "anthropic" | "openai" | "openai_compatible";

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
};

export class ProviderCheckError extends Error {
  constructor(public code: "bad_key" | "unreachable" | "no_models" | "provider_error") {
    super(code);
  }
}

const CHECK_TIMEOUT_MS = 15_000;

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
      baseURL: cfg.kind === "openai_compatible" ? cfg.baseUrl : undefined,
      timeout: CHECK_TIMEOUT_MS,
      maxRetries: 0,
    });
    const ids: string[] = [];
    for await (const m of client.models.list()) ids.push(m.id);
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
