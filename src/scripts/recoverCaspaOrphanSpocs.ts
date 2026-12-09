// File: recoverCaspaOrphanSpocs.ts
// Path: src/scripts/recoverCaspaOrphanSpocs.ts
//
// One-off (25 Nov 2026): 18 SPOCs of the 21 Nov CASPA B2B import were skipped because CASPA hung them on
// a second, duplicate client id (49988 = DMart, 48863 = L&T Technology Services, 82148 = NLC India) that
// is not in the client sheet. The companies ARE in the CRM — the SPOCs go there, by the shared rule
// (spocContact.service): the same person already there is completed (empty fields + contact list), a new
// one is added. Reads data-import/normalized/spocs.json (normalize.py).
//   npx tsx src/scripts/recoverCaspaOrphanSpocs.ts            # dry run
//   npx tsx src/scripts/recoverCaspaOrphanSpocs.ts --apply

import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { runInTenant } from "@/utils/prisma/tenant";
import { toNameKey } from "@/utils/names";
import { linkSpocPersons } from "@/services/person.service";
import { addContacts, findSameSpoc, type ContactInput } from "@/services/spocContact.service";

const APPLY = process.argv.includes("--apply");
const DIR = path.resolve(__dirname, "../../data-import");
/** CASPA's duplicate client id → the client's name in the CRM */
const SAME_CLIENT: Record<number, string> = { 49988: "AVENUE SUPERMARTS LIMITED", 48863: "L&T TECHNOLOGY SERVICES LIMITED", 82148: "NLC INDIA LIMITED" };

type S = {
  legacyId: number; clientLegacyId: number; firstName: string; lastName: string | null; email: string | null; phone: string | null; phone2: string | null; phone3: string | null;
  designation: string | null; linkedin: string | null; state: string | null; district: string | null; city: string | null; pincode: string | null; address: string | null;
  salesStatus: string | null; serviceLine: string; source: string; handler: number | null; associate: number | null; callConnected: boolean | null;
  comments: { text: string; at: string | null }[];
};
const spocs = (JSON.parse(fs.readFileSync(path.join(DIR, "normalized/spocs.json"), "utf8")) as { spocs: S[] }).spocs.filter((s) => SAME_CLIENT[s.clientLegacyId]);
const log: string[] = [];
const created: string[] = [], notes: string[] = [];
const filled: { id: string; before: Record<string, unknown> }[] = [];
const empty = (v: unknown) => v === null || v === undefined || v === "";

async function run(siva: { id: string; tenantId: string }) {
  const users = new Map((await prisma.user.findMany({ where: { legacyCaspaId: { not: null } }, select: { id: true, legacyCaspaId: true } })).map((u) => [u.legacyCaspaId!, u.id]));
  const bu = await prisma.businessUnit.findFirstOrThrow({ where: { code: "B2B" }, select: { id: true } });
  const sls = new Map((await prisma.serviceLine.findMany({ select: { id: true, code: true } })).map((s) => [s.code, s.id]));
  const lk = new Map((await prisma.lookup.findMany({ where: { type: { in: ["SALES_STATUS", "SPOC_SOURCE"] } } })).map((l) => [`${l.type}|${l.label.toLowerCase()}`, l.id] as [string, string]).concat(
    (await prisma.lookup.findMany({ where: { type: "SPOC_SOURCE" } })).map((l) => [`SPOC_SOURCE|${l.code}`, l.id] as [string, string])));
  const newIds: string[] = [];
  for (const s of spocs) {
    const client = await prisma.client.findFirstOrThrow({ where: { name: SAME_CLIENT[s.clientLegacyId]!, deletedAt: null }, select: { id: true, name: true } });
    const nameKey = toNameKey(s.firstName, s.lastName);
    const label = `${s.firstName} ${s.lastName ?? ""}`.trim();
    const want = {
      email: s.email, phone: s.phone, phone2: s.phone2, phone3: s.phone3, designation: s.designation, linkedinUrl: s.linkedin,
      state: s.state, district: s.district, city: s.city, pincode: s.pincode, address: s.address, callConnected: s.callConnected,
      salesStatusId: s.salesStatus ? (lk.get(`SALES_STATUS|${s.salesStatus.toLowerCase()}`) ?? null) : null,
    };
    const ex = await findSameSpoc(prisma, client.id, { email: s.email, phones: [s.phone, s.phone2, s.phone3], nameKey });
    let spocId: string, handlerId: string;
    if (ex) {
      // already there: fill what is empty; every other email / phone / LinkedIn → the contact list
      const data: Record<string, unknown> = {}, before: Record<string, unknown> = {};
      const extra: ContactInput[] = [];
      for (const [k, v] of Object.entries(want)) {
        if (empty(v)) continue;
        const cur = (ex as Record<string, unknown>)[k];
        if (empty(cur)) { data[k] = v; before[k] = cur ?? null; }
        else if (String(cur).toLowerCase() !== String(v).toLowerCase()) {
          if (k === "email") extra.push({ kind: "EMAIL", value: String(v) });
          else if (k.startsWith("phone")) extra.push({ kind: "PHONE", value: String(v) });
          else if (k === "linkedinUrl") extra.push({ kind: "LINKEDIN", value: String(v) });
        }
      }
      log.push(`${label} → already at ${client.name}${Object.keys(data).length ? `; filled ${Object.keys(data).join(", ")}` : ""}${extra.length ? `; +${extra.length} to contact list` : ""}`);
      if (APPLY) {
        if (Object.keys(data).length) { await prisma.clientSpoc.update({ where: { id: ex.id }, data }); filled.push({ id: ex.id, before }); }
        if (extra.length) await addContacts(prisma, ex, extra, { source: "CASPA_IMPORT" });
        if (!ex.legacyCaspaId && !(await prisma.clientSpoc.count({ where: { legacyCaspaId: s.legacyId } }))) await prisma.clientSpoc.update({ where: { id: ex.id }, data: { legacyCaspaId: s.legacyId } });
      }
      spocId = ex.id; handlerId = ex.handlerId;
    } else {
      handlerId = (s.handler && users.get(s.handler)) || (s.associate && users.get(s.associate)) ||
        (await prisma.clientAssignment.findFirst({ where: { clientId: client.id, endedAt: null }, select: { userId: true } }))?.userId || siva.id;
      log.push(`${label} → added to ${client.name}`);
      if (!APPLY) continue;
      const row = await prisma.clientSpoc.create({
        data: {
          ...(Object.fromEntries(Object.entries(want).filter(([, v]) => !empty(v))) as object),
          tenantId: siva.tenantId, clientId: client.id, firstName: s.firstName, lastName: s.lastName, nameKey,
          handlerId, addedById: handlerId, businessUnitId: bu.id, serviceLineId: sls.get(s.serviceLine) ?? sls.get("CSR")!,
          sourceId: lk.get(`SPOC_SOURCE|${s.source}`) ?? null, approvalStatus: "APPROVED", approvedById: siva.id, approvedAt: new Date(),
          ...(!(await prisma.clientSpoc.count({ where: { legacyCaspaId: s.legacyId } })) && { legacyCaspaId: s.legacyId }),
        } as Prisma.ClientSpocUncheckedCreateInput,
        select: { id: true },
      });
      spocId = row.id; created.push(row.id); newIds.push(row.id);
    }
    for (const n of s.comments) {
      if (!APPLY || (await prisma.clientNote.count({ where: { clientId: client.id, spocId, content: n.text } }))) continue;
      notes.push((await prisma.clientNote.create({ data: { clientId: client.id, spocId, authorId: handlerId, content: n.text }, select: { id: true } })).id);
    }
  }
  if (APPLY && newIds.length) await linkSpocPersons(newIds);
  console.log(`\n${APPLY ? "APPLIED" : "DRY RUN — nothing written"} — ${spocs.length} SPOCs`);
  for (const l of log) console.log("  ·", l);
  if (APPLY) {
    const file = path.join(DIR, "reports", `orphan-spocs-import-${new Date().toISOString().slice(0, 19).replace(/[:.]/g, "-")}.json`);
    fs.writeFileSync(file, JSON.stringify({ created, notes, filled, log }, null, 1));
    console.log(`report: ${file}`);
  }
}

(async () => {
  const siva = await prisma.user.findUniqueOrThrow({ where: { email: "siva.sarathy@sfjbs.com" }, select: { id: true, tenantId: true } });
  await runInTenant(siva.tenantId, () => run(siva));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
