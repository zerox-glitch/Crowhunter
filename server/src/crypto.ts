import crypto from "node:crypto";
import { config } from "./config.js";
import { logger } from "./logger.js";

let key: Buffer | null = null;

if (config.tokenEncryptionKey) {
  const raw = config.tokenEncryptionKey;
  const decoded = /^[0-9a-f]{64}$/i.test(raw)
    ? Buffer.from(raw, "hex")
    : Buffer.from(raw, "base64");
  if (decoded.length !== 32) {
    throw new Error("TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes (base64 or hex)");
  }
  key = decoded;
} else if (config.nodeEnv === "production") {
  logger.warn(
    "TOKEN_ENCRYPTION_KEY is not set. OAuth tokens will be stored unencrypted in the local database."
  );
}

export function seal(value: string): string {
  if (!key) return `plain:${value}`;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${Buffer.concat([iv, tag, encrypted]).toString("base64")}`;
}

export function open(value: string): string {
  if (value.startsWith("plain:")) return value.slice(6);
  if (!value.startsWith("enc:v1:")) throw new Error("Unknown encrypted token format");
  if (!key) throw new Error("TOKEN_ENCRYPTION_KEY is required to decrypt stored OAuth tokens");
  const data = Buffer.from(value.slice(7), "base64");
  const iv = data.subarray(0, 12);
  const tag = data.subarray(12, 28);
  const encrypted = data.subarray(28);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}
