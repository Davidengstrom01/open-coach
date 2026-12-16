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

import { climb, trim } from "../src/dashboards/session.js";
describe("route maths", () => {
  it("ignores elevation noise under 2 m", () => {
    expect(climb([10, 11, 10, 11.5, 10, 14, 13, 18, null, 16])).toEqual({ ascent: 8, descent: 2 });
    expect(climb([0, 1, 2, 3, 3.5])).toEqual({ ascent: 4, descent: 0 }); // climb to the finish counts
  });
  it("hides both ends, or all of a route too short to hide safely", () => {
    const pts = Array.from({ length: 11 }, (_, k) => [0, 0, null, k * 100, k, null, 0] as [number, number, null, number, number, null, 0]);
    expect(trim(pts, 200).map((p) => p[3])).toEqual([200, 300, 400, 500, 600, 700, 800]);
    expect(trim(pts, 0)).toHaveLength(11);
    expect(trim(pts, 500)).toEqual([]);
  });
});
