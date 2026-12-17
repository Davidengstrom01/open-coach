import { eq } from "drizzle-orm";
import { aiProviders, auditLog, images, messages, type Db } from "@open-coach/db";
import type { Encryptor } from "../lib/crypto.js";
import { buildContext } from "./context.js";
import { canSeeImages, type LlmConfig, type RunTurn, type TurnImage } from "./llm.js";
import { runTool } from "./tools.js";

export type MessageRow = typeof messages.$inferSelect;
export type MessageKind = MessageRow["kind"];

/** One coach turn at a time per user: a chat message and a scheduled check-in never overlap. */
const busy = new Set<string>();
export const isBusy = (userId: string) => busy.has(userId);

export class NoAiError extends Error {}
export class CantSeeImagesError extends Error {}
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
  /** A photo with the message (stored on the server, sent to the AI with this turn only). */
  image?: TurnImage;
}

/** The AI the coach uses, ready for the adapter, or null if none is set up. */
export async function providerConfig(db: Db, enc: Encryptor, userId: string): Promise<LlmConfig | null> {
  const [p] = await db.select().from(aiProviders).where(eq(aiProviders.userId, userId)).limit(1);
  return p ? { kind: p.kind, model: p.model, apiKey: p.apiKeyEnc ? enc.decrypt(p.apiKeyEnc) : null, baseUrl: p.baseUrl } : null;
}

/**
 * Runs one coach turn: builds context, calls the AI with tools, saves receipts and the reply.
 * Returns every message it created, in order. On AI failure it throws with `.created` attached.
 */
export async function coachTurn(o: TurnOptions): Promise<MessageRow[]> {
  if (busy.has(o.userId)) throw new BusyError();
  const [provider] = await o.db.select().from(aiProviders).where(eq(aiProviders.userId, o.userId)).limit(1);
  if (!provider) throw new NoAiError();
  if (o.image && !canSeeImages(provider)) throw new CantSeeImagesError();
  busy.add(o.userId);
  const created: MessageRow[] = [];
  try {
    const ctx = await buildContext(o.db, o.userId);
    if (o.saveAsUserMessage) {
      let attachments: { type: "image"; id: string }[] | undefined;
      if (o.image) {
        const data = Buffer.from(o.image.base64, "base64");
        const [img] = await o.db.insert(images).values({ userId: o.userId, mime: o.image.mime, data, bytes: data.length }).returning({ id: images.id });
        attachments = [{ type: "image", id: img!.id }];
      }
      const [m] = await o.db.insert(messages).values({ userId: o.userId, role: "user", content: o.text, attachments }).returning();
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
      for (const x of out.extra ?? []) {
        const [m] = await o.db
          .insert(messages)
          .values({ userId: o.userId, role: "tool", kind: "receipt", toolName: name, receipt: x.receipt, toolCallId: x.auditId, content: "{}" })
          .returning();
        created.push(m!);
        await o.db.update(auditLog).set({ messageId: m!.id }).where(eq(auditLog.id, x.auditId));
      }
      return { content: JSON.stringify(out.result).slice(0, 20_000), isError: out.isError };
    };
    try {
      const result = await o.runTurn(
        { kind: provider.kind, model: provider.model, apiKey: provider.apiKeyEnc ? o.enc.decrypt(provider.apiKeyEnc) : null, baseUrl: provider.baseUrl },
        ctx,
        o.image ? `${o.text || "Here is a photo of what I ate."}\n\n[The user attached a photo.]` : o.text,
        exec,
        o.image,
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
