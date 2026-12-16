import { describe, expect, it } from "vitest";
import { Encryptor } from "../src/lib/crypto.js";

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
