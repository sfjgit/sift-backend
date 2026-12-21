// File: waPersonal.service.ts
// Path: src/services/waPersonal.service.ts
//
// SL13: CASPA's "personal numbers only" rule for WhatsApp (view_spoc_kaas/taas_dashboard.php
// b2ispoc_waPersonalCond L9972, b2ispoc_waNotPersonalNumbers L9937, b2ispoc_waKeepPersonal L10002).
// A SPOC is messaged only when Mobile 1 is a PERSONAL Indian mobile:
//   • 10 digits, or 11 starting 0, or 12 starting 91; the last 10 start with 6–9;
//   • not written like a landline ("080-…", "+91 (022) …");
//   • not a company's own number (on a client record);
//   • not shared by two or more different people in the SPOC list (switchboard, office, assistant).
// CASPA applies it on the KaaS and TaaS dashboards only (the CSR, B2G and B2I ones don't), so here it
// applies to SPOCs on those service lines, plus OEM (KaaS family). Widen RULE_LINES to apply it to more.

import prisma from "@/utils/prisma/client";

export const RULE_LINES = new Set(["KAAS", "TAAS", "OEM"]);
export const NOT_PERSONAL_TEXT = "No personal mobile number (office, company or shared number)";

const TTL = 15 * 60_000; // CASPA keeps the list 15 minutes per login
const cache = new Map<string, { at: number; set: Set<string> }>();

const TITLE = /^(dr|mr|mrs|ms|miss|prof|capt|col|er|ca|adv)\.?\s+/i;
const firstWord = (name: string | null) => (name ?? "").trim().toLowerCase().replace(TITLE, "").match(/[a-z]+/)?.[0] ?? "";

/** the last 10 digits that are NOT personal: company numbers + numbers of 2+ different people */
export async function notPersonalNumbers(tenantId: string): Promise<Set<string>> {
  const hit = cache.get(tenantId);
  if (hit && Date.now() - hit.at < TTL) return hit.set;
  const set = new Set<string>();
  // 1. on a client record = the company's number ("080 1234 5678 / 98450 12345" → each part)
  const clients = await prisma.client.findMany({ where: { tenantId, phone: { not: null } }, select: { phone: true } });
  for (const c of clients)
    for (const part of (c.phone ?? "").split(/[/,;]/)) {
      const d = part.replace(/\D/g, "");
      if (d.length >= 10) set.add(d.slice(-10));
    }
  // 2. one number, two or more different people (by first name, titles dropped)
  const shared = await prisma.$queryRaw<{ n: string; names: (string | null)[] }[]>`
    SELECT right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) n, array_agg("firstName") names
    FROM "ClientSpoc"
    WHERE "tenantId" = ${tenantId} AND length(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g')) >= 10
    GROUP BY 1 HAVING count(*) >= 2`;
  for (const r of shared) if (new Set(r.names.map(firstWord).filter(Boolean)).size >= 2) set.add(r.n);
  cache.set(tenantId, { at: Date.now(), set });
  return set;
}

/** CASPA b2ispoc_waPersonalCond on one raw Mobile 1 */
export function isPersonalMobile(raw: string | null | undefined, notPersonal: Set<string>): boolean {
  const t = String(raw ?? "").trim();
  const d = t.replace(/\D/g, "");
  const okLen = d.length === 10 || (d.length === 11 && d[0] === "0") || (d.length === 12 && d.startsWith("91"));
  if (!okLen) return false;
  const ten = d.slice(-10);
  if (!/^[6-9]\d{9}$/.test(ten)) return false;
  if (/^(\+?91[ -]*)?\(?0\d{2,4}\)?[ -]/.test(t)) return false; // written like a landline: STD code first
  return !notPersonal.has(ten);
}

/**
 * For each SPOC: may it be messaged on WhatsApp under this rule? true when its service line is outside
 * RULE_LINES (CASPA had no such rule there) or Mobile 1 is personal.
 */
export async function personalOk(
  tenantId: string,
  spocs: { id: string; phone: string | null; serviceLine?: { code: string | null } | null }[],
): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  const ruled = spocs.filter((s) => RULE_LINES.has((s.serviceLine?.code ?? "").toUpperCase()));
  for (const s of spocs) out.set(s.id, true);
  if (!ruled.length) return out;
  const np = await notPersonalNumbers(tenantId);
  for (const s of ruled) out.set(s.id, isPersonalMobile(s.phone, np));
  return out;
}
