// File: sendLock.service.ts
// Path: src/services/sendLock.service.ts
//
// 🔒 Test lock for the first real sends. With SEND_ONLY_TO set on the server ("98450xxxxx, name@company.com"), the
// sender (n8n) is only ever handed these mobiles / e-mail addresses: other campaigns are not listed as due, other
// recipients are left out and stay waiting, other queued replies are not handed over. Empty = normal sending.
// GET /svc/health says whether the lock is on, so it can be checked before a test starts.

import { mobile10 } from "@/controller/whatsapp.controller";

export type SendLock = { mobiles: string[]; emails: string[] };

/** null = no lock. Anything written there switches the lock on, also when nothing in it can be read (then nobody gets anything). */
export function sendLock(raw = process.env.SEND_ONLY_TO): SendLock | null {
  if (!raw?.trim()) return null;
  const parts = raw.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);
  return {
    mobiles: parts.filter((p) => !p.includes("@")).map(mobile10).filter(Boolean),
    emails: parts.filter((p) => p.includes("@")).map((p) => p.toLowerCase()),
  };
}

export const lockAllows = (lock: SendLock | null, channel: string, to: string | null | undefined) =>
  !lock || (channel === "WHATSAPP" ? lock.mobiles.includes(mobile10(to) || "-") : lock.emails.includes((to ?? "").trim().toLowerCase()));
