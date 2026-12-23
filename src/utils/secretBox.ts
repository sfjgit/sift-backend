// File: secretBox.ts
// Path: src/utils/secretBox.ts
//
// Seal / open a small secret (a person's own Claude key, F1) for storage: AES-256-GCM with a server key
// from USER_SECRET_KEY (any string; hashed to 32 bytes), else derived from JWT_SECRET. Stored as
// base64(iv | tag | ciphertext). Never log what goes in or comes out.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const serverKey = () =>
  createHash("sha256")
    .update(process.env.USER_SECRET_KEY?.trim() || `sift-user-secret|${process.env.JWT_SECRET ?? ""}`)
    .digest();

export function seal(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", serverKey(), iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64");
}

/** null when it can't be opened (wrong server key, damaged) */
export function open(sealed: string): string | null {
  try {
    const raw = Buffer.from(sealed, "base64");
    const d = createDecipheriv("aes-256-gcm", serverKey(), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** sk-ant-a…wxyz — the only form a key is ever shown in */
export const maskKey = (k: string) => (k ? `${k.slice(0, 7)}...${k.slice(-4)}` : "");
