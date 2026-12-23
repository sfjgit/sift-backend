// File: importCaspaSheets.ts
// Path: src/scripts/importCaspaSheets.ts
//
// Imports the CASPA client + SPOC sheets (cleaned by data-import/tools/normalize.py)
// into the CRM. Dry run by default — prints what would happen, writes nothing.
//   python3 data-import/tools/normalize.py
//   npx tsx src/scripts/importCaspaSheets.ts            # dry run
//   npx tsx src/scripts/importCaspaSheets.ts --apply    # write
//
// Rules
//  - match: client by CASPA id → CIN → exact name; SPOC by CASPA id → email → name within the client
//  - existing records: only EMPTY fields are filled (CRM values are never overwritten); missing
//    children (offices, CSR years, programmes, assignments, notes, tasks) are added
//  - new records follow the earlier CASPA import: clients ACTIVE (PENDING if "Need Approval From
//    Lead"), SPOCs APPROVED, BU B2B, service line from the sheet (KaaS / TaaS / CSR), source CASPA import
//  - pick-list values the CRM doesn't have yet (industry, category …) are added to the pick-list
//  - --apply saves data-import/reports/import-<time>.json: every row created (for undo) and the
//    old value of every field filled, plus the rows that were skipped and why

import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import bcrypt from "bcrypt";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { runInTenant } from "@/utils/prisma/tenant";
import { toNameKey } from "@/utils/names";
import { csrNameKey } from "@/services/csrProgram.service";
import { FINDER_LOCATION_TYPE } from "@/config/pipeline";
import { ownershipFromCin, yearFromCin } from "@/services/clientAddons.service";
import { linkSpocPersons } from "@/services/person.service";

const APPLY = process.argv.includes("--apply");
const DIR = path.resolve(__dirname, "../../data-import");
const C = JSON.parse(fs.readFileSync(path.join(DIR, "normalized/clients.json"), "utf8")) as { clients: any[]; problems: any[] };
const S = JSON.parse(fs.readFileSync(path.join(DIR, "normalized/spocs.json"), "utf8")) as { spocs: any[]; problems: any[] };

const count: Record<string, number> = {};
const bump = (k: string, n = 1) => (count[k] = (count[k] ?? 0) + n);
const created: Record<string, string[]> = {};
const filled: { model: string; id: string; before: Record<string, unknown> }[] = [];
const skipped: { what: string; id: unknown; why: string }[] = [];
const made = (model: string, id: string) => (created[model] ??= []).push(id);
const dec = (x: number | null | undefined) => (x == null ? null : new Prisma.Decimal(Math.round(x * 100) / 100));
// schema stores sdgs as Int[] (goal numbers 1–17); the sheet gives text like "SDG 4 - Quality Education, SDG 10 - …"
const parseSdgs = (v?: string | null): number[] => {
  if (!v) return [];
  const out = new Set<number>();
  for (const m of String(v).matchAll(/SDG\s*0*(\d{1,2})/gi)) { const n = Number(m[1]); if (n >= 1 && n <= 17) out.add(n); }
  if (out.size === 0) for (const m of String(v).matchAll(/\b0*(\d{1,2})\b/g)) { const n = Number(m[1]); if (n >= 1 && n <= 17) out.add(n); }
  return [...out].sort((a, b) => a - b);
};
const fake = (p: string) => `dry-${p}-${Math.random().toString(36).slice(2)}`;
const addrKey = (a?: string | null) => (a ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 60);
const istDate = (d?: string | null, t?: string | null) => {
  if (!d || !/^\d{4}-\d{2}-\d{2}/.test(d)) return null;
  const x = new Date(`${d.slice(0, 10)}T${/^\d{1,2}:\d{2}/.test(t ?? "") ? t!.padStart(5, "0").slice(0, 5) : "10:00"}:00+05:30`);
  return isNaN(x.getTime()) ? null : x;
};
const stamp = (v?: string | null) => {
  if (!v) return null;
  const x = new Date(/^\d{4}-\d{2}-\d{2} \d/.test(v) ? `${v.replace(" ", "T")}+05:30` : v);
  return isNaN(x.getTime()) ? null : x;
};

/** only the fields that are empty in the CRM row */
function fillEmpty<T extends Record<string, unknown>>(row: T, want: Partial<T>) {
  const data: Record<string, unknown> = {};
  const before: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(want)) {
    if (v === null || v === undefined || v === "") continue;
    const cur = row[k];
    if (cur === null || cur === undefined || cur === "") {
      data[k] = v;
      before[k] = cur ?? null;
    }
  }
  return { data, before };
}

async function main() {
  const siva = await prisma.user.findUniqueOrThrow({ where: { email: "siva.sarathy@sfjbs.com" }, select: { id: true, tenantId: true } });
  await runInTenant(siva.tenantId, () => run(siva));
}

async function run(siva: { id: string; tenantId: string }) {
  const tenantId = siva.tenantId;
  // ── reference data
  const users = new Map((await prisma.user.findMany({ where: { legacyCaspaId: { not: null } }, select: { id: true, legacyCaspaId: true } })).map((u) => [u.legacyCaspaId!, u.id]));
  // CASPA owners not in the CRM yet → inactive placeholder accounts (like the earlier import), to merge into real people later
  const template = await prisma.user.findFirstOrThrow({ where: { email: { endsWith: "@legacy.sfjbs.invalid" } }, select: { roleId: true } });
  for (const legacy of [4326, 4289, 4365, 4320, 3577, 4402, 4399, 3561, 3637]) {
    if (users.has(legacy)) continue;
    bump("placeholder users created");
    if (!APPLY) { users.set(legacy, fake("user")); continue; }
    const u = await prisma.user.create({
      data: {
        tenantId, email: `caspa.${legacy}@legacy.sfjbs.invalid`, firstName: "Legacy user", lastName: String(legacy),
        isActive: false, roleId: template.roleId, legacyCaspaId: legacy, createdById: siva.id,
        passwordHash: await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 10),
      },
      select: { id: true },
    });
    made("user", u.id);
    users.set(legacy, u.id);
  }
  const bu = await prisma.businessUnit.findFirstOrThrow({ where: { code: "B2B" }, select: { id: true } });
  const sls = new Map((await prisma.serviceLine.findMany({ select: { id: true, code: true } })).map((x) => [x.code ?? "", x.id]));
  const lookups = new Map<string, Map<string, string>>();
  for (const l of await prisma.lookup.findMany({ select: { id: true, type: true, label: true, code: true } })) {
    const m = lookups.get(l.type) ?? new Map<string, string>();
    m.set(l.label.toLowerCase(), l.id);
    m.set((l.code ?? "").toLowerCase(), l.id);
    lookups.set(l.type, m);
  }
  const look = async (type: string, label?: string | null) => {
    if (!label) return null;
    // broken cells (task JSON spilt into the column, GPS numbers, "CSR-1,CSR-New") are not pick-list values
    if (/[{}"]|task_|closed_at|^[\d.\s-]+$|^CSR-\d/i.test(label)) {
      skipped.push({ what: `pick-list ${type}`, id: label.slice(0, 60), why: "broken cell value — left empty" });
      return null;
    }
    const m = lookups.get(type) ?? new Map<string, string>();
    lookups.set(type, m);
    const hit = m.get(label.toLowerCase());
    if (hit) return hit;
    const code = label.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 60) || "OTHER";
    // different labels can squash to the same code ("Power & Energy" / "Power Energy") and
    // (tenantId, type, code) is unique — reuse the existing row instead of failing the import
    const byCode = m.get(code.toLowerCase());
    if (byCode) { m.set(label.toLowerCase(), byCode); return byCode; }
    bump(`new pick-list value (${type})`);
    let id: string;
    if (APPLY) {
      try {
        id = (await prisma.lookup.create({ data: { tenantId, type: type as never, code, label: label.slice(0, 100) }, select: { id: true } })).id;
        made("lookup", id);
      } catch (e: any) {
        if (e?.code !== "P2002") throw e;
        const found = await prisma.lookup.findFirst({ where: { tenantId, type: type as never, code }, select: { id: true } });
        if (!found) throw e;
        id = found.id;
      }
    } else id = fake("lookup");
    m.set(label.toLowerCase(), id);
    m.set(code.toLowerCase(), id);
    return id;
  };
  const locType = new Map((await prisma.lookup.findMany({ where: { type: "LOCATION_TYPE" }, select: { id: true, code: true } })).map((l) => [l.code, l.id]));

  // ── preload existing CRM rows into memory (one bulk read per table) so per-row matching is
  //    in-memory, not ~220ms/round-trip to Neon × ~15 reads/row (that made the run take hours)
  const t0 = Date.now();
  type CRow = { id: string; legacyCaspaId: number | null; name: string; website: string | null; linkedinUrl: string | null; businessUnitId: string | null; deletedAt: Date | null };
  const clientById = new Map<string, CRow>();
  const clientByLegacy = new Map<number, CRow>();
  const clientByNameLower = new Map<string, CRow>();
  const clientByCin = new Map<string, CRow>();
  for (const c of (await prisma.client.findMany({ select: { id: true, legacyCaspaId: true, name: true, website: true, linkedinUrl: true, businessUnitId: true, deletedAt: true } })) as CRow[]) {
    clientById.set(c.id, c);
    if (c.legacyCaspaId != null) clientByLegacy.set(c.legacyCaspaId, c);
    if (c.deletedAt == null && !clientByNameLower.has(c.name.toLowerCase())) clientByNameLower.set(c.name.toLowerCase(), c);
  }
  for (const co of await prisma.clientCompany.findMany({ select: { clientId: true, cin: true } })) {
    const row = clientById.get(co.clientId);
    if (co.cin && row && !clientByCin.has(co.cin)) clientByCin.set(co.cin, row);
  }
  const regByClient = new Map((await prisma.clientCompany.findMany()).map((r) => [r.clientId, r]));
  const csrByClient = new Map((await prisma.clientCsr.findMany()).map((r) => [r.clientId, r]));
  const locAddrsByClient = new Map<string, string[]>();
  for (const l of await prisma.clientLocation.findMany({ select: { clientId: true, addressLine: true } }))
    (locAddrsByClient.get(l.clientId) ?? locAddrsByClient.set(l.clientId, []).get(l.clientId)!).push(l.addressLine ?? "");
  const csrFinByKey = new Map((await prisma.clientCsrFinancial.findMany()).map((r) => [`${r.clientId}|${r.fy}`, r]));
  const corpFinKeys = new Set((await prisma.clientCorporateFinancial.findMany({ select: { clientId: true, fy: true } })).map((r) => `${r.clientId}|${r.fy}`));
  const progByClient = new Map<string, Set<string>>();
  for (const p of await prisma.clientCsrProgram.findMany({ select: { clientId: true, fy: true, nameKey: true } }))
    (progByClient.get(p.clientId) ?? progByClient.set(p.clientId, new Set()).get(p.clientId)!).add(`${p.fy}|${p.nameKey}`);
  const assignByClient = new Map<string, Set<string>>();   // active assignments → set of userIds
  const firstAssignByClient = new Map<string, string>();    // any one active assignee (handler fallback)
  for (const a of await prisma.clientAssignment.findMany({ where: { endedAt: null }, select: { clientId: true, userId: true } })) {
    (assignByClient.get(a.clientId) ?? assignByClient.set(a.clientId, new Set()).get(a.clientId)!).add(a.userId);
    if (!firstAssignByClient.has(a.clientId)) firstAssignByClient.set(a.clientId, a.userId);
  }
  const noteByClient = new Map<string, Set<string>>();      // all note contents at a client
  const noteBySpoc = new Set<string>();                     // `${clientId}|${spocId}|${content}`
  for (const n of await prisma.clientNote.findMany({ select: { clientId: true, spocId: true, content: true } })) {
    (noteByClient.get(n.clientId) ?? noteByClient.set(n.clientId, new Set()).get(n.clientId)!).add(n.content);
    if (n.spocId) noteBySpoc.add(`${n.clientId}|${n.spocId}|${n.content}`);
  }
  const taskBySpoc = new Set(
    (await prisma.workTask.findMany({ where: { spocId: { not: null } }, select: { clientId: true, spocId: true, title: true } })).map((t) => `${t.clientId}|${t.spocId}|${t.title}`),
  );
  const spocByLegacy = new Map<number, any>();
  const spocByEmail = new Map<string, any>();
  const spocByClientName = new Map<string, any>();
  for (const sp of await prisma.clientSpoc.findMany()) {
    if (sp.legacyCaspaId != null) spocByLegacy.set(sp.legacyCaspaId, sp);
    if (sp.email && !spocByEmail.has(sp.email)) spocByEmail.set(sp.email, sp);
    const k = `${sp.clientId}|${sp.nameKey}`;
    if (!spocByClientName.has(k)) spocByClientName.set(k, sp);
  }
  console.log(`  preloaded CRM indexes in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // ── write buffers: rows are built in memory and inserted with createMany in chunks — one
  //    round-trip per ~1000 rows instead of one per row (row-by-row took hours over the network).
  //    ids are generated here so children can point at their parent without reading the row back.
  const buf = { client: [], company: [], csr: [], location: [], csrFin: [], corpFin: [], program: [], assignment: [], note: [], spoc: [], task: [] } as Record<string, any[]> & Record<"client" | "company" | "csr" | "location" | "csrFin" | "corpFin" | "program" | "assignment" | "note" | "spoc" | "task", any[]>;
  const upd = { client: [], company: [], csr: [], csrFin: [], spoc: [] } as Record<"client" | "company" | "csr" | "csrFin" | "spoc", { id?: string; clientId?: string; data: any }[]>;
  const uuid = () => crypto.randomUUID();
  const CHUNK = 1000;
  const DELEGATE: Record<string, string> = {
    client: "client", company: "clientCompany", csr: "clientCsr", location: "clientLocation",
    csrFin: "clientCsrFinancial", corpFin: "clientCorporateFinancial", program: "clientCsrProgram",
    assignment: "clientAssignment", note: "clientNote", spoc: "clientSpoc", task: "workTask",
  };
  const flush = async (model: string) => {
    const rows = buf[model] ?? [];
    if (!rows.length) return;
    const total = rows.length;
    for (let i = 0; i < total; i += CHUNK) {
      await (prisma as any)[DELEGATE[model]!].createMany({ data: rows.slice(i, i + CHUNK), skipDuplicates: true });
      console.log(`    ${model}: ${Math.min(i + CHUNK, total)}/${total}`);
    }
    rows.length = 0;
  };
  const runUpdates = async (model: "client" | "company" | "csr" | "csrFin" | "spoc", delegate: string, by: "id" | "clientId" = "id") => {
    const rows = upd[model] ?? [];
    if (!rows.length) return;
    console.log(`    updating ${rows.length} ${delegate}`);
    for (const r of rows) await (prisma as any)[delegate].update({ where: by === "id" ? { id: r.id } : { clientId: r.clientId }, data: r.data });
    rows.length = 0;
  };

  // ── clients
  const clientIdByLegacy = new Map<number, string>();
  for (const [i, c] of C.clients.entries()) {
    if (i % 100 === 0) console.log(`  clients ${i}/${C.clients.length}`);
    let ex: CRow | undefined =
      (c.legacyId != null ? clientByLegacy.get(c.legacyId) : undefined) ??
      (c.cin ? clientByCin.get(c.cin) : undefined) ??
      clientByNameLower.get((c.name ?? "").toLowerCase());
    // core client fields only — company facts → company add-on, CSR → CSR add-on (below)
    const want = {
      name: c.name,
      website: c.website,
      linkedinUrl: c.linkedin,
      businessUnitId: bu.id,
    };
    const companyFacts = {
      employeeCount: c.employees,
      industryId: await look("INDUSTRY", c.industry),
      categoryId: await look("CLIENT_CATEGORY", c.category),
      linkedinEmployees: c.linkedinEmployees,
    };
    const latest = [...c.csr].filter((y: any) => y.spent != null).sort((a: any, b: any) => b.fy.localeCompare(a.fy))[0];
    let clientId: string;
    let hasLocations = 0;
    if (ex) {
      if (ex.legacyCaspaId && ex.legacyCaspaId !== c.legacyId) {
        skipped.push({ what: "client", id: c.legacyId, why: `matches CRM client "${ex.name}" by CIN/name but that has CASPA id ${ex.legacyCaspaId}` });
        bump("clients skipped (conflict)");
        continue;
      }
      const { data, before } = fillEmpty(ex as any, { ...want, legacyCaspaId: c.legacyId } as any);
      if (Object.keys(data).length) {
        bump("clients updated (empty fields filled)");
        if (APPLY) {
          upd.client.push({ id: ex.id, data });
          filled.push({ model: "client", id: ex.id, before });
        }
      } else bump("clients already complete");
      clientId = ex.id;
      hasLocations = (locAddrsByClient.get(clientId) ?? []).length;
    } else {
      bump("clients created");
      if (APPLY) {
        clientId = uuid();
        buf.client.push({
          ...(Object.fromEntries(Object.entries(want).filter(([, v]) => v !== null && v !== undefined)) as any),
          id: clientId,
          tenantId,
          status: c.status,
          legacyCaspaId: c.legacyId,
          createdById: users.get(c.addedBy) ?? siva.id,
          ...(c.status === "ACTIVE" && { approvedById: siva.id, approvedAt: new Date() }),
        });
        made("client", clientId);
      } else clientId = fake("client");
    }
    clientIdByLegacy.set(c.legacyId, clientId);
    // keep the in-memory indexes in step with what this run creates (within-batch dedup)
    if (!ex) {
      const row: CRow = { id: clientId, legacyCaspaId: c.legacyId ?? null, name: c.name, website: c.website ?? null, linkedinUrl: c.linkedin ?? null, businessUnitId: bu.id, deletedAt: null };
      clientById.set(clientId, row);
      if (c.legacyId != null) clientByLegacy.set(c.legacyId, row);
      if (c.name && !clientByNameLower.has(c.name.toLowerCase())) clientByNameLower.set(c.name.toLowerCase(), row);
      if (c.cin && !clientByCin.has(c.cin)) clientByCin.set(c.cin, row);
    }
    // add-ons (23 Nov 2026): registration + CSR profile — fill what is empty
    if (APPLY) {
      const reg = regByClient.get(clientId) ?? null;
      const regWant = { ...companyFacts, cin: c.cin ?? null, isListed: c.listed, marketCapRs: dec(c.marketCap), subCategory: c.subCategory, ownership: ownershipFromCin(c.cin), yearOfIncorporation: yearFromCin(c.cin) };
      const cinOwner = c.cin ? clientByCin.get(c.cin) : null;
      const cinFree = !c.cin || !cinOwner || cinOwner.id === clientId;
      if (!cinFree) { delete (regWant as any).cin; delete (regWant as any).ownership; delete (regWant as any).yearOfIncorporation; }
      const regData = reg ? fillEmpty(reg as any, regWant as any).data : Object.fromEntries(Object.entries(regWant).filter(([, v]) => v !== null && v !== undefined));
      if (Object.keys(regData).length) {
        bump(reg ? "registrations completed" : "registrations added");
        if (reg) upd.company.push({ clientId, data: regData });
        else buf.company.push({ tenantId, clientId, ...regData });
      }
      const csr = csrByClient.get(clientId) ?? null;
      const csrWant = { csrEligible: c.csrEligible, foundationName: c.foundationName, foundationWebsite: c.foundationWebsite, ...(latest && { latestFy: latest.fy, latestSpentRs: dec(latest.spent) }) };
      const csrData = csr ? fillEmpty(csr as any, csrWant as any).data : Object.fromEntries(Object.entries(csrWant).filter(([, v]) => v !== null && v !== undefined));
      if (Object.keys(csrData).length) {
        bump(csr ? "CSR profiles completed" : "CSR profiles added");
        if (csr) upd.csr.push({ clientId, data: csrData });
        else buf.csr.push({ clientId, ...csrData });
      }
    }
    // offices: head office when the client has none; branches not already on file
    const known = new Set((locAddrsByClient.get(clientId) ?? []).map((a) => addrKey(a)));
    const offices: any[] = [];
    if (!hasLocations && (c.hq.address || c.hq.state)) offices.push({ ...c.hq, type: "HQ", primary: true });
    for (const b of c.branches) offices.push({ ...b, type: FINDER_LOCATION_TYPE[b.type] ?? "OFFICE", primary: false });
    for (const o of offices) {
      const k = addrKey(o.address);
      if (k && known.has(k)) continue;
      known.add(k);
      bump(o.primary ? "head offices added" : "branch offices added");
      if (APPLY) {
        const id = uuid();
        buf.location.push({
          id,
          clientId,
          typeId: locType.get(o.type) ?? null,
          addressLine: o.address,
          city: o.city ?? o.district ?? null,
          district: o.district,
          state: o.state,
          pincode: o.pincode,
          latitude: o.lat == null || o.lng == null ? null : new Prisma.Decimal(o.lat),
          longitude: o.lat == null || o.lng == null ? null : new Prisma.Decimal(o.lng),
          isPrimary: !!o.primary,
          dmEvidence: o.evidence ?? null,
          addedById: siva.id,
        });
        made("clientLocation", id);
      }
    }

    // CSR figures by FY (fill empty, never touch locked rows)
    for (const y of c.csr) {
      const cur = csrFinByKey.get(`${clientId}|${y.fy}`) ?? null;
      const want2 = { spentRs: dec(y.spent), budgetRs: dec(y.budget), unspentRs: dec(y.unspent) };
      if (cur) {
        if (cur.isLocked) continue;
        const { data, before } = fillEmpty(cur as any, want2 as any);
        if (!Object.keys(data).length) continue;
        bump("CSR years updated");
        if (APPLY) {
          upd.csrFin.push({ id: cur.id, data });
          filled.push({ model: "clientCsrFinancial", id: cur.id, before });
        }
      } else {
        bump("CSR years added");
        if (APPLY) { const id = uuid(); buf.csrFin.push({ id, clientId, fy: y.fy, ...want2, evidence: "CASPA import" }); made("clientCsrFinancial", id); }
      }
    }
    if (c.corporate && (c.corporate.paidUp != null || c.corporate.authorised != null)) {
      const cur = corpFinKeys.has(`${clientId}|${c.corporate.fy}`);
      if (!cur) {
        bump("company financials added");
        if (APPLY) {
          const id = uuid();
          buf.corpFin.push({ id, clientId, fy: c.corporate.fy, paidUpCapitalRs: dec(c.corporate.paidUp), authorisedCapitalRs: dec(c.corporate.authorised), source: "CASPA import", updatedById: siva.id });
          made("clientCorporateFinancial", id);
        }
      }
    }

    // programmes (unique per client + FY + name)
    const progs = c.programs.map((p: any) => ({ ...p, key: csrNameKey(p.name) })).filter((p: any) => p.key);
    const have = progByClient.get(clientId) ?? new Set<string>();
    const newProgs = progs.filter((p: any) => !have.has(`${p.fy}|${p.key}`));
    bump("programmes added", newProgs.length);
    if (APPLY && newProgs.length)
      for (const p of newProgs as any[])
        buf.program.push({
          clientId, fy: p.fy, name: p.name, nameKey: p.key, sectorText: p.sector, locationNote: p.locations,
          budgetRs: dec(p.budget), beneficiaries: p.beneficiaries == null ? null : String(p.beneficiaries), sdgs: parseSdgs(p.sdgs), updatedById: siva.id,
        });

    // assignments
    for (const u of c.assignTo) {
      const userId = users.get(u);
      if (!userId) { bump("assignments skipped (CASPA user not in CRM)"); continue; }
      if (assignByClient.get(clientId)?.has(userId)) continue;
      bump("assignments added");
      if (APPLY) {
        const id = uuid();
        buf.assignment.push({ id, clientId, userId, assignedById: siva.id, note: "CASPA import" });
        made("clientAssignment", id);
      }
      // so a SPOC at this client can fall back to its new owner as handler
      (assignByClient.get(clientId) ?? assignByClient.set(clientId, new Set()).get(clientId)!).add(userId);
      if (!firstAssignByClient.has(clientId)) firstAssignByClient.set(clientId, userId);
    }
    // notes
    for (const n of c.notes) {
      if (noteByClient.get(clientId)?.has(n)) continue;
      bump("client notes added");
      if (APPLY) { const id = uuid(); buf.note.push({ id, clientId, authorId: users.get(c.addedBy) ?? siva.id, content: n }); made("clientNote", id); }
    }
    if (c.placements || c.trainings) bump("clients with placement/training records NOT imported (no table yet)");
  }

  // write the clients and everything hanging off them, parents first (foreign keys)
  if (APPLY) {
    console.log("  writing clients …");
    await flush("client");
    for (const m of ["company", "csr", "location", "csrFin", "corpFin", "program", "assignment", "note"]) await flush(m);
    await runUpdates("client", "client");
    await runUpdates("company", "clientCompany", "clientId");
    await runUpdates("csr", "clientCsr", "clientId");
    await runUpdates("csrFin", "clientCsrFinancial");
  }

  // ── SPOCs
  const sourceIds = { CASPA_IMPORT: await look("SPOC_SOURCE", "CASPA_IMPORT"), APOLLO: await look("SPOC_SOURCE", "APOLLO") };
  for (const [i, s] of S.spocs.entries()) {
    if (i % 250 === 0) console.log(`  spocs ${i}/${S.spocs.length}`);
    const clientId = clientIdByLegacy.get(s.clientLegacyId) ?? clientByLegacy.get(s.clientLegacyId)?.id;
    if (!clientId) { skipped.push({ what: "spoc", id: s.legacyId, why: `client CASPA id ${s.clientLegacyId} not found` }); bump("SPOCs skipped (no client)"); continue; }
    const nameKey = toNameKey(s.firstName, s.lastName);
    let ex: any = spocByLegacy.get(s.legacyId) ?? null;
    let emailOwner: any = s.email ? spocByEmail.get(s.email) ?? null : null;
    if (!ex && emailOwner && emailOwner.clientId === clientId) ex = emailOwner;
    if (!ex) ex = spocByClientName.get(`${clientId}|${nameKey}`) ?? null;
    if (emailOwner && ex && emailOwner.id === ex.id) emailOwner = null;
    let email = s.email;
    // the same email at another client = the same person in another role: keep it (linked to one Person after)
    if (emailOwner && (!ex || emailOwner.id !== ex.id)) {
      if (emailOwner.clientId === clientId) { email = null; bump("SPOC emails left out (another SPOC at this client has it)"); }
      else bump("SPOCs also at another client (same person)");
    }

    const handlerId = users.get(s.handler) ?? users.get(s.associate) ?? firstAssignByClient.get(clientId) ?? siva.id;
    const want = {
      email, phone: s.phone, phone2: s.phone2, phone3: s.phone3, designation: s.designation, linkedinUrl: s.linkedin,
      state: s.state, district: s.district, city: s.city, pincode: s.pincode, address: s.address,
      latitude: s.lat == null || s.lng == null ? null : new Prisma.Decimal(s.lat), longitude: s.lat == null || s.lng == null ? null : new Prisma.Decimal(s.lng),
      distanceKm: s.distanceKm == null ? null : new Prisma.Decimal(Math.round(s.distanceKm * 10) / 10),
      erp: s.erp, seniority: s.seniority,
      totalExpYears: s.totalExp == null ? null : new Prisma.Decimal(s.totalExp), currentOrgExpYears: s.currentExp == null ? null : new Prisma.Decimal(s.currentExp),
      callConnected: s.callConnected,
      salesStatusId: await look("SALES_STATUS", s.salesStatus),
      roleCategoryId: await look("SPOC_ROLE", s.roleCategory),
      decisionAuthorityId: await look("DECISION_AUTHORITY", s.decisionAuthority),
    };
    let spocId: string;
    if (ex) {
      const { data, before } = fillEmpty(ex as any, { ...want, legacyCaspaId: s.legacyId } as any);
      if (Object.keys(data).length) {
        bump("SPOCs updated (empty fields filled)");
        if (APPLY) { upd.spoc.push({ id: ex.id, data }); filled.push({ model: "clientSpoc", id: ex.id, before }); }
      } else bump("SPOCs already complete");
      spocId = ex.id;
    } else {
      bump("SPOCs created");
      if (APPLY) {
        spocId = uuid();
        buf.spoc.push({
          ...(Object.fromEntries(Object.entries(want).filter(([, v]) => v !== null && v !== undefined)) as any),
          id: spocId,
          tenantId, clientId, firstName: s.firstName, lastName: s.lastName, nameKey,
          handlerId, addedById: handlerId, businessUnitId: bu.id, serviceLineId: sls.get(s.serviceLine) ?? sls.get("CSR")!,
          sourceId: sourceIds[s.source as "CASPA_IMPORT" | "APOLLO"], approvalStatus: "APPROVED", approvedById: siva.id, approvedAt: new Date(),
          legacyCaspaId: s.legacyId,
        });
        made("clientSpoc", spocId);
      } else spocId = fake("spoc");
      // register for within-batch dedup (same email / name / legacy id appearing again)
      const nr = { id: spocId, legacyCaspaId: s.legacyId ?? null, clientId, nameKey, email };
      if (s.legacyId != null) spocByLegacy.set(s.legacyId, nr);
      if (email && !spocByEmail.has(email)) spocByEmail.set(email, nr);
      if (!spocByClientName.has(`${clientId}|${nameKey}`)) spocByClientName.set(`${clientId}|${nameKey}`, nr);
    }

    // call comments → notes tagged with the SPOC
    for (const n of s.comments) {
      if (noteBySpoc.has(`${clientId}|${spocId}|${n.text}`)) continue;
      bump("SPOC comments added");
      if (APPLY) { const id = uuid(); buf.note.push({ id, clientId, spocId, authorId: handlerId, content: n.text, ...(stamp(n.at) && { createdAt: stamp(n.at)! }) }); made("clientNote", id); }
    }
    // tasks → calls / follow-ups
    for (const t of s.tasks) {
      if (taskBySpoc.has(`${clientId}|${spocId}|${t.task_name}`)) continue;
      const st = (t.status ?? "").toLowerCase();
      const status = st.startsWith("close") || st === "done" || st === "completed" ? "DONE" : st.includes("progress") ? "IN_PROGRESS" : "OPEN";
      bump(`SPOC tasks added (${status.toLowerCase()})`);
      if (APPLY) {
        const id = uuid();
        buf.task.push({
          id,
          tenantId, clientId, spocId, kind: /call|wa\b|whatsapp/i.test(t.task_name) ? "CALL" : "TASK", title: t.task_name.slice(0, 300),
          dueAt: istDate(t.task_date, t.task_time), status, assigneeId: handlerId, createdById: handlerId,
          closeNote: t.close_note, ...(status === "DONE" && { closedAt: stamp(t.closed_at) ?? new Date(), closedById: handlerId }),
          ...(stamp(t.created_at) && { createdAt: stamp(t.created_at)! }),
        });
        made("workTask", id);
      }
    }
  }

  // write the SPOCs, then what hangs off them
  if (APPLY) {
    console.log("  writing SPOCs …");
    await flush("spoc");
    await flush("note");
    await flush("task");
    await runUpdates("spoc", "clientSpoc");
  }

  // new SPOC rows → their Person (person.service merge rules)
  if (APPLY) bump("SPOCs linked to people", await linkSpocPersons());

  for (const p of C.problems) skipped.push({ what: "client row", id: p.line ?? p.id, why: p.why });
  for (const p of S.problems) skipped.push({ what: "spoc row", id: p.line ?? p.id, why: p.why });

  console.log(`\n${APPLY ? "APPLIED" : "DRY RUN — nothing written"}`);
  for (const [k, v] of Object.entries(count).sort()) console.log(`  ${String(v).padStart(6)}  ${k}`);
  console.log(`  ${String(skipped.length).padStart(6)}  rows skipped / to check by hand`);
  fs.mkdirSync(path.join(DIR, "reports"), { recursive: true });
  const file = path.join(DIR, "reports", `${APPLY ? "import" : "dryrun"}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.json`);
  fs.writeFileSync(file, JSON.stringify({ applied: APPLY, at: new Date().toISOString(), count, created, filled, skipped }, null, 1));
  console.log(`report: ${file}`);
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    // keep the undo list even when it stops half way (re-running is safe: matches skip what's already in)
    fs.mkdirSync(path.join(DIR, "reports"), { recursive: true });
    const file = path.join(DIR, "reports", `FAILED-${APPLY ? "import" : "dryrun"}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.json`);
    fs.writeFileSync(file, JSON.stringify({ applied: APPLY, failed: String(e), count, created, filled, skipped }, null, 1));
    console.error(`partial report: ${file}`);
    process.exit(1);
  });
