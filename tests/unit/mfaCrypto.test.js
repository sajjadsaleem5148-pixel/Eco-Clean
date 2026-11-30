import { describe, it, expect } from "vitest";
import { randomBytes } from "node:crypto";
import { parseKey, encryptSecret, decryptSecret } from "@/lib/mfaCrypto";

const key = randomBytes(32);

describe("encryptSecret and decryptSecret", () => {
  it("gives the same secret back", () => {
    const text = encryptSecret("GEZDGNBVGY3TQOJQ", key);
    expect(decryptSecret(text, key)).toBe("GEZDGNBVGY3TQOJQ");
  });

  it("gives a different result every time and never contains the secret", () => {
    const a = encryptSecret("GEZDGNBVGY3TQOJQ", key);
    const b = encryptSecret("GEZDGNBVGY3TQOJQ", key);
    expect(a).not.toBe(b);
    expect(a.includes("GEZDGNBVGY3TQOJQ")).toBe(false);
    expect(a.indexOf("v1.")).toBe(0);
  });

  it("refuses a wrong key", () => {
    const text = encryptSecret("SECRET", key);
    expect(() => decryptSecret(text, randomBytes(32))).toThrow();
  });

  it("refuses a message that was changed", () => {
    const parts = encryptSecret("SECRET", key).split(".");
    const data = Buffer.from(parts[3], "base64");
    data[0] = data[0] ^ 1;
    parts[3] = data.toString("base64");
    expect(() => decryptSecret(parts.join("."), key)).toThrow();
  });

  it("refuses text that is not a saved secret", () => {
    ["", "abc", "v2.a.b.c", null, undefined].forEach((v) => expect(() => decryptSecret(v, key)).toThrow());
  });
});

describe("parseKey", () => {
  it("accepts 32 bytes written in base64 and refuses anything else", () => {
    expect(parseKey(randomBytes(32).toString("base64")).length).toBe(32);
    ["", "short", undefined, null, randomBytes(16).toString("base64"), randomBytes(33).toString("base64")].forEach((v) => {
      expect(() => parseKey(v)).toThrow();
    });
  });
});
