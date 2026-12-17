import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { aiProviders, type Db } from "@open-coach/db";
import type { Encryptor } from "../lib/crypto.js";
import { localOllama, PROVIDER_LABEL, ProviderCheckError, type ProviderConfig, type ProviderKind } from "./providers.js";

export interface AiDeps {
  db: Db;
  enc: Encryptor;
  listModels: (cfg: ProviderConfig) => Promise<string[]>;
}

const kinds = ["anthropic", "openai", "openai_compatible", "gemini"] as const;
const providerBody = {
  type: "object",
  required: ["kind"],
  additionalProperties: false,
  properties: {
    kind: { type: "string", enum: kinds },
    apiKey: { type: "string", maxLength: 512 },
    baseUrl: { type: "string", maxLength: 512, pattern: "^https?://" },
    model: { type: "string", minLength: 1, maxLength: 200 },
  },
} as const;

interface ProviderBody {
  kind: ProviderKind;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

const strict = { config: { rateLimit: { max: 30, timeWindow: "15 minutes" } } };

export async function aiRoutes(app: FastifyInstance, deps: AiDeps) {
  const { db, enc } = deps;
  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
  };

  const current = async (userId: string) => (await db.select().from(aiProviders).where(eq(aiProviders.userId, userId)).limit(1))[0] ?? null;

  /** What the phone may know: never the key itself. Each user has their own AI. */
  const status = async (req: FastifyRequest) => {
    const p = await current(req.user!.id);
    if (!p) return { configured: false as const };
    const key = p.apiKeyEnc ? enc.decrypt(p.apiKeyEnc) : null;
    return {
      configured: true as const,
      provider: { kind: p.kind, label: p.label, model: p.model, baseUrl: p.baseUrl, keyHint: key ? `…${key.slice(-4)}` : null },
    };
  };

  const validate = (b: ProviderBody): string | null => {
    if (b.kind === "openai_compatible" && !b.baseUrl) return "base_url_required";
    if (b.kind !== "openai_compatible" && !b.apiKey?.trim()) return "key_required";
    return null;
  };

  const check = async (b: ProviderBody, reply: FastifyReply) => {
    const problem = validate(b);
    if (problem) return { error: problem };
    try {
      return { models: await deps.listModels({ kind: b.kind, apiKey: b.apiKey?.trim(), baseUrl: b.baseUrl?.trim() }) };
    } catch (err) {
      if (err instanceof ProviderCheckError) return { error: err.code };
      reply.log.error(err);
      return { error: "provider_error" };
    }
  };

  app.get("/api/ai/status", { preHandler: requireUser }, status);

  /** Choices the setup screen can offer, e.g. Ollama running on this server. */
  app.get("/api/ai/options", { preHandler: requireUser }, async () => ({ ollama: localOllama() }));

  /** Try a key without saving it; returns the models to choose from. */
  app.post<{ Body: ProviderBody }>("/api/ai/check", { ...strict, preHandler: requireUser, schema: { body: providerBody } }, async (req, reply) => {
    const r = await check(req.body, reply);
    if ("error" in r) return reply.code(400).send(r);
    return r;
  });

  /** Check again and save as the one AI the coach uses. The key is encrypted at rest. */
  app.put<{ Body: ProviderBody }>("/api/ai/provider", { ...strict, preHandler: requireUser, schema: { body: providerBody } }, async (req, reply) => {
    const b = req.body;
    if (!b.model) return reply.code(400).send({ error: "model_required" });
    const r = await check(b, reply);
    if ("error" in r) return reply.code(400).send(r);
    if (!r.models.includes(b.model)) return reply.code(400).send({ error: "unknown_model" });
    await db.transaction(async (tx) => {
      await tx.delete(aiProviders).where(eq(aiProviders.userId, req.user!.id));
      await tx.insert(aiProviders).values({
        userId: req.user!.id,
        kind: b.kind,
        label: b.kind === "openai_compatible" && b.baseUrl?.trim() === localOllama()?.baseUrl ? "Ollama on this server" : PROVIDER_LABEL[b.kind],
        baseUrl: b.kind === "openai_compatible" ? b.baseUrl!.trim() : null,
        model: b.model!,
        apiKeyEnc: b.apiKey?.trim() ? enc.encrypt(b.apiKey.trim()) : null,
        isDefault: true,
      });
    });
    return status(req);
  });
}
