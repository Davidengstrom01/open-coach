import { describe, expect, it } from "vitest";
import { Encryptor } from "../src/lib/crypto.js";
import { hashPassword, verifyPassword } from "../src/lib/password.js";
import { base32Decode, base32Encode, totpAt, verifyTotp } from "../src/lib/totp.js";

describe("totp", () => {
  // RFC 6238 appendix B, SHA-1 seed, truncated to 6 digits.
  const secret = base32Encode(Buffer.from("12345678901234567890"));
  it.each([
    [59, "287082"],
    [1111111109, "081804"],
    [1234567890, "005924"],
    [2000000000, "279037"],
  ])("matches RFC vector at t=%i", (t, code) => {
    expect(totpAt(secret, t * 1000)).toBe(code);
  });
  it("accepts one step of drift and rejects others", () => {
    const now = 1_700_000_000_000;
    expect(verifyTotp(secret, totpAt(secret, now - 30_000), now)).toBe(true);
    expect(verifyTotp(secret, totpAt(secret, now - 90_000), now)).toBe(false);
    expect(verifyTotp(secret, "12345", now)).toBe(false);
  });
  it("round-trips base32", () => {
    const b = Buffer.from([0, 1, 2, 250, 255, 7, 8]);
    expect(base32Decode(base32Encode(b))).toEqual(b);
  });
});

describe("encryption", () => {
  const enc = new Encryptor(Buffer.alloc(32, 7).toString("base64"));
  it("round-trips and detects tampering", () => {
    const c = enc.encrypt("sk-secret");
    expect(c).not.toContain("sk-secret");
    expect(enc.decrypt(c)).toBe("sk-secret");
    const parts = c.split(":");
    parts[3] = Buffer.from("tampered").toString("base64");
    expect(() => enc.decrypt(parts.join(":"))).toThrow();
  });
  it("rejects a short key", () => {
    expect(() => new Encryptor(Buffer.alloc(16).toString("base64"))).toThrow();
  });
});

describe("password", () => {
  it("verifies the right password only", async () => {
    const h = await hashPassword("correct horse battery");
    expect(await verifyPassword("correct horse battery", h)).toBe(true);
    expect(await verifyPassword("wrong horse battery", h)).toBe(false);
  });
});
