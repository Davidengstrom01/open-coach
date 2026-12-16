import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/** URL-safe random token. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** AES-256-GCM encryption for secrets at rest (API keys, TOTP secrets, Garmin tokens). */
export class Encryptor {
  private readonly key: Buffer;

  constructor(base64Key: string | undefined) {
    if (!base64Key) throw new Error("APP_ENCRYPTION_KEY is not set (openssl rand -base64 32)");
    this.key = Buffer.from(base64Key, "base64");
    if (this.key.length !== 32) throw new Error("APP_ENCRYPTION_KEY must decode to 32 bytes");
  }

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(":");
  }

  decrypt(payload: string): string {
    const [version, iv, tag, data] = payload.split(":");
    if (version !== "v1" || !iv || !tag || !data) throw new Error("Unknown ciphertext format");
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
  }
}
