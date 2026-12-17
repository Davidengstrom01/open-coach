import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { aiProviders, users, type Db } from "@open-coach/db";
import type { Encryptor } from "../lib/crypto.js";
import { ownerShares, resolveProvider, setOwnerSharing } from "./resolve.js";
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

  /** Is there an owner's AI that others may use? */
  const sharedAvailable = async () => {
    const [owner] = await db.select().from(users).where(eq(users.role, "owner")).limit(1);
    if (!owner || !(await ownerShares(db, owner.id))) return false;
    return (await db.select().from(aiProviders).where(eq(aiProviders.userId, owner.id)).limit(1)).length > 0;
  };

  /**
   * What the phone may know: never the key itself. A user without their own AI uses the owner's
   * when the owner shares it; they see whose it is and the model, never even the key's last digits.
   */
  const status = async (req: FastifyRequest) => {
    const me = req.user!;
    const r = await resolveProvider(db, me.id);
    const owner = me.role === "owner";
    const sharing = owner ? { sharing: await ownerShares(db, me.id) } : { sharedAvailable: await sharedAvailable() };
    if (!r) return { configured: false as const, ...sharing };
    const p = r.row;
    const key = !r.sharedBy && p.apiKeyEnc ? enc.decrypt(p.apiKeyEnc) : null;
    return {
      configured: true as const,
      ...sharing,
      provider: { kind: p.kind, label: p.label, model: p.model, baseUrl: r.sharedBy ? null : p.baseUrl, keyHint: key ? `…${key.slice(-4)}` : null, sharedBy: r.sharedBy },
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

  /** Stop using your own AI and go back to the shared one (if the owner shares it). */
  app.delete("/api/ai/provider", { preHandler: requireUser }, async (req) => {
    await db.delete(aiProviders).where(eq(aiProviders.userId, req.user!.id));
    return status(req);
  });

  /** The owner lets everyone without their own AI use the owner's, or stops it. */
  app.put<{ Body: { share: boolean } }>(
    "/api/ai/sharing",
    { preHandler: requireUser, schema: { body: { type: "object", required: ["share"], properties: { share: { type: "boolean" } }, additionalProperties: false } } },
    async (req, reply) => {
      if (req.user!.role !== "owner") return reply.code(403).send({ error: "owner_only" });
      await setOwnerSharing(db, req.user!.id, req.body.share);
      return status(req);
    },
  );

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
