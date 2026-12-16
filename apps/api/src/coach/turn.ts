import { eq } from "drizzle-orm";
import { aiProviders, auditLog, messages, type Db } from "@open-coach/db";
import type { Encryptor } from "../lib/crypto.js";
import { buildContext } from "./context.js";
import type { LlmConfig, RunTurn } from "./llm.js";
import { runTool } from "./tools.js";

export type MessageRow = typeof messages.$inferSelect;
export type MessageKind = MessageRow["kind"];

/** One coach turn at a time per user: a chat message and a scheduled check-in never overlap. */
const busy = new Set<string>();
export const isBusy = (userId: string) => busy.has(userId);

export class NoAiError extends Error {}
export class BusyError extends Error {}

export interface TurnOptions {
  db: Db;
  enc: Encryptor;
  runTurn: RunTurn;
  userId: string;
  /** What the AI is asked. */
  text: string;
  /** Saved as the user's message (a chat), or not (a scheduled check-in, where `text` is an instruction). */
  saveAsUserMessage: boolean;
  /** Kind of the coach's reply: "chat", or "followup_am" / "followup_pm" / "reminder". */
  replyKind: MessageKind;
}

/** The AI the coach uses, ready for the adapter, or null if none is set up. */
export async function providerConfig(db: Db, enc: Encryptor): Promise<LlmConfig | null> {
  const [p] = await db.select().from(aiProviders).where(eq(aiProviders.isDefault, true)).limit(1);
  return p ? { kind: p.kind, model: p.model, apiKey: p.apiKeyEnc ? enc.decrypt(p.apiKeyEnc) : null, baseUrl: p.baseUrl } : null;
}

/**
 * Runs one coach turn: builds context, calls the AI with tools, saves receipts and the reply.
 * Returns every message it created, in order. On AI failure it throws with `.created` attached.
 */
export async function coachTurn(o: TurnOptions): Promise<MessageRow[]> {
  if (busy.has(o.userId)) throw new BusyError();
  const [provider] = await o.db.select().from(aiProviders).where(eq(aiProviders.isDefault, true)).limit(1);
  if (!provider) throw new NoAiError();
  busy.add(o.userId);
  const created: MessageRow[] = [];
  try {
    const ctx = await buildContext(o.db, o.userId);
    if (o.saveAsUserMessage) {
      const [m] = await o.db.insert(messages).values({ userId: o.userId, role: "user", content: o.text }).returning();
      created.push(m!);
    }
    const exec = async (name: string, input: unknown) => {
      const out = await runTool(ctx.tool, name, input);
      if (out.receipt) {
        const [m] = await o.db
          .insert(messages)
          .values({ userId: o.userId, role: "tool", kind: "receipt", toolName: name, receipt: out.receipt, toolCallId: out.auditId, content: JSON.stringify(out.result).slice(0, 4000) })
          .returning();
        created.push(m!);
        if (out.auditId) await o.db.update(auditLog).set({ messageId: m!.id }).where(eq(auditLog.id, out.auditId));
      }
      return { content: JSON.stringify(out.result).slice(0, 20_000), isError: out.isError };
    };
    try {
      const result = await o.runTurn(
        { kind: provider.kind, model: provider.model, apiKey: provider.apiKeyEnc ? o.enc.decrypt(provider.apiKeyEnc) : null, baseUrl: provider.baseUrl },
        ctx,
        o.text,
        exec,
      );
      const [m] = await o.db
        .insert(messages)
        .values({ userId: o.userId, role: "assistant", kind: o.replyKind, content: result.text || "Done.", provider: provider.kind, model: provider.model, inputTokens: result.inputTokens, outputTokens: result.outputTokens })
        .returning();
      created.push(m!);
      return created;
    } catch (err) {
      throw Object.assign(err as Error, { created });
    }
  } finally {
    busy.delete(o.userId);
  }
}
