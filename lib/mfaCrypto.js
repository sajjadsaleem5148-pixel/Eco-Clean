import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// AES-256-GCM. The stored text looks like: v1.iv.tag.data (each part in base64).
const VERSION = "v1";

export function parseKey(value) {
  const key = Buffer.from(String(value == null ? "" : value), "base64");
  if (key.length !== 32) throw new Error("The MFA key must be 32 bytes written in base64.");
  return key;
}

export function getKeyFromEnv() {
  return parseKey(process.env.MFA_ENCRYPTION_KEY);
}

export function isKeyConfigured() {
  try {
    getKeyFromEnv();
    return true;
  } catch (err) {
    return false;
  }
}

export function encryptSecret(plain, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64"), tag.toString("base64"), data.toString("base64")].join(".");
}

// Throws when the text is unreadable, was changed, or the key is wrong.
export function decryptSecret(payload, key) {
  const parts = String(payload == null ? "" : payload).split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) throw new Error("Unreadable secret");
  const iv = Buffer.from(parts[1], "base64");
  const tag = Buffer.from(parts[2], "base64");
  const data = Buffer.from(parts[3], "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}
