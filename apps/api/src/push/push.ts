import { eq } from "drizzle-orm";
import * as webpush from "web-push";
import { appConfig, pushSubscriptions, type Db } from "@open-coach/db";
import type { Encryptor } from "../lib/crypto.js";

export interface PushPayload {
  title: string;
  body: string;
  /** Where tapping the notification opens the app. */
  url?: string;
  tag?: string;
}

export type SendFn = (sub: webpush.PushSubscription, payload: string, opts: webpush.RequestOptions) => Promise<{ statusCode: number }>;

/** The server's Web Push key pair, made on first use; the private half is stored encrypted. */
export async function vapidKeys(db: Db, enc: Encryptor) {
  const rows = await db.select().from(appConfig);
  const get = (k: string) => rows.find((r) => r.key === k)?.value;
  let pub = get("vapid_public");
  let privEnc = get("vapid_private_enc");
  if (!pub || !privEnc) {
    const k = webpush.generateVAPIDKeys();
    pub = k.publicKey;
    privEnc = enc.encrypt(k.privateKey);
    await db
      .insert(appConfig)
      .values([
        { key: "vapid_public", value: pub },
        { key: "vapid_private_enc", value: privEnc },
      ])
      .onConflictDoNothing();
    // Another process may have won the race: read back what is stored.
    const again = await db.select().from(appConfig);
    pub = again.find((r) => r.key === "vapid_public")!.value;
    privEnc = again.find((r) => r.key === "vapid_private_enc")!.value;
  }
  return { publicKey: pub, privateKey: enc.decrypt(privEnc) };
}

export class Pusher {
  constructor(
    private db: Db,
    private enc: Encryptor,
    private send: SendFn = (s, p, o) => webpush.sendNotification(s, p, o),
  ) {}

  /** Sends to every subscription of the user; drops subscriptions the push service says are gone. */
  async notify(userId: string, payload: PushPayload): Promise<number> {
    const subs = await this.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
    if (!subs.length) return 0;
    const keys = await vapidKeys(this.db, this.enc);
    const subject = process.env.APP_URL?.startsWith("https://") ? process.env.APP_URL : "mailto:open-coach@localhost";
    let sent = 0;
    for (const s of subs) {
      try {
        await this.send({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), {
          vapidDetails: { subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
          TTL: 6 * 3600,
          urgency: "normal",
          topic: payload.tag,
        });
        sent++;
        await this.db.update(pushSubscriptions).set({ lastSuccessAt: new Date() }).where(eq(pushSubscriptions.id, s.id));
      } catch (err) {
        const code = (err as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) await this.db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, s.id));
      }
    }
    return sent;
  }
}
