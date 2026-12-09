// File: importB2iSheets.ts
// Path: src/scripts/importB2iSheets.ts
//
// CASPA B2I sheets (institutes + their SPOCs; cleaned by data-import/tools/normalize_b2i.py)
// → B2I clients (type INSTITUTION) with the institution add-on, office contact, head office with GPS,
// who handles them, their reports (NIRF / IQAC / annual … — links into the shared S3 bucket),
// and their SPOCs (linked to Persons) with call comments and tasks.
//   python3 -I data-import/tools/normalize_b2i.py "../old crm/b2i_clients.csv" "../old crm/university_b2i_spocs.csv"
//   npx tsx src/scripts/importB2iSheets.ts            # dry run
//   npx tsx src/scripts/importB2iSheets.ts --apply
//
// Rules
//  - match: institute by its CASPA B2I id (ClientInstitution.caspaId) → exact name; existing rows only get
//    their EMPTY fields filled. CASPA's B2I ids are their own series, so Client/ClientSpoc.legacyCaspaId
//    (B2B ids) are not used.
//  - SPOC match within the institute: email → name. Only SPOCs with an email or phone come in (normalizer);
//    a role written as the name ("Vice Chancellor") is flagged for review.
//  - written in batches with ids made here, so the report lists every created row (undo = delete those).

import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import bcrypt from "bcrypt";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { runInTenant } from "@/utils/prisma/tenant";
import { toNameKey } from "@/utils/names";
import { linkSpocPersons } from "@/services/person.service";
import { addContacts } from "@/services/spocContact.service";

const APPLY = process.argv.includes("--apply");
const DIR = path.resolve(__dirname, "../../data-import");

type Doc = { type: string; fy: string; fileKey: string; fileName: string | null; sourceUrl: string | null };
type Inst = {
  legacyId: number; name: string; shortName: string | null; website: string | null; linkedin: string | null; email: string | null; phone: string | null;
  hq: { address: string | null; state: string | null; district: string | null; pincode: string | null; lat: number | null; lng: number | null };
  institution: Record<string, unknown> & { type: string | null; accreditations: string[] };
  assignTo: number[];
  documents: Doc[];
};
type Spoc = {
  legacyId: number; clientLegacyId: number; firstName: string; lastName: string | null; email: string | null; phone: string | null; phone2: string | null; phone3: string | null;
  designation: string | null; linkedin: string | null; state: string | null; district: string | null; city: string | null; pincode: string | null; address: string | null;
  lat: number | null; lng: number | null; erp: string | null; salesStatus: string | null; roleCategory: string | null; decisionAuthority: string | null; seniority: string | null;
  callConnected: boolean | null; emailCheck: string | null; serviceLine: "KAAS" | "TAAS"; handler: number | null; associate: number | null; roleAsName: boolean;
  comments: { text: string; at: string | null }[]; tasks: Record<string, string | null>[];
};
const D = JSON.parse(fs.readFileSync(path.join(DIR, "normalized/b2i.json"), "utf8")) as { institutes: Inst[]; spocs: Spoc[]; problems: { id: unknown; why: string; what?: string }[] };

const count: Record<string, number> = {};
const bump = (k: string, n = 1) => (count[k] = (count[k] ?? 0) + n);
const created: Record<string, string[]> = {};
const filled: { model: string; id: string; before: Record<string, unknown> }[] = [];
const skipped: { what: string; id: unknown; why: string }[] = [];
const uuid = () => crypto.randomUUID();
const empty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
const fillEmpty = (row: Record<string, unknown>, want: Record<string, unknown>) => {
  const data: Record<string, unknown> = {}, before: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(want)) if (!empty(v) && empty(row[k])) { data[k] = v; before[k] = row[k] ?? null; }
  return { data, before };
};
const real = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => !empty(v))) as Partial<T>;
// CASPA's email check (status_validation) → contact status
const emailCheck = (v?: string | null) => (v === "good" ? "GOOD" : v === "risky" ? "RISKY" : v === "bad" ? "WRONG" : "UNVERIFIED") as "GOOD" | "RISKY" | "WRONG" | "UNVERIFIED";
const dec = (x: number | null | undefined) => (x == null ? null : new Prisma.Decimal(x));
const stamp = (v?: string | null) => {
  if (!v) return null;
  const x = new Date(/^\d{4}-\d{2}-\d{2} \d/.test(v) ? `${v.replace(" ", "T")}+05:30` : v);
  return isNaN(x.getTime()) ? null : x;
};
const istDate = (d?: string | null, t?: string | null) => {
  if (!d || !/^\d{4}-\d{2}-\d{2}/.test(d)) return null;
  const x = new Date(`${d.slice(0, 10)}T${/^\d{1,2}:\d{2}/.test(t ?? "") ? t!.padStart(5, "0").slice(0, 5) : "10:00"}:00+05:30`);
  return isNaN(x.getTime()) ? null : x;
};

/** createMany in chunks; remembers the ids for the undo report */
async function insert(model: string, rows: ({ id: string } & Record<string, unknown>)[], size = 500) {
  if (!rows.length) return;
  bump(`${model} rows`, rows.length);
  if (!APPLY) return;
  const delegate = (prisma as unknown as Record<string, { createMany: (a: { data: unknown[] }) => Promise<unknown> }>)[model]!;
  for (let i = 0; i < rows.length; i += size) {
    await delegate.createMany({ data: rows.slice(i, i + size) });
    (created[model] ??= []).push(...rows.slice(i, i + size).map((r) => r.id));
  }
}

async function main() {
  const siva = await prisma.user.findUniqueOrThrow({ where: { email: "siva.sarathy@sfjbs.com" }, select: { id: true, tenantId: true } });
  await runInTenant(siva.tenantId, () => run(siva));
}

async function run(siva: { id: string; tenantId: string }) {
  const tenantId = siva.tenantId;
  const bu = await prisma.businessUnit.findFirstOrThrow({ where: { code: "B2I" }, select: { id: true } });
  const sls = new Map((await prisma.serviceLine.findMany({ select: { id: true, code: true } })).map((s) => [s.code, s.id]));
  const lk = async (type: string) => new Map((await prisma.lookup.findMany({ where: { type } })).flatMap((l) => [[l.code, l.id], [l.label.toLowerCase(), l.id]] as [string, string][]));
  const instTypes = await lk("INSTITUTE_TYPE"), docTypes = await lk("DOCUMENT_TYPE"), locTypes = await lk("LOCATION_TYPE"), sources = await lk("SPOC_SOURCE");
  const pick: Record<string, Map<string, string>> = { SALES_STATUS: await lk("SALES_STATUS"), SPOC_ROLE: await lk("SPOC_ROLE"), DECISION_AUTHORITY: await lk("DECISION_AUTHORITY") };
  // only values the pick-list already has: the rows a stray quote shifted carry user ids, times and
  // "good" into these columns, which must not become pick-list values
  const look = (type: string, label?: string | null) => {
    if (!label) return null;
    const hit = pick[type]!.get(label.toLowerCase());
    if (!hit) bump(`${type} values not recognised (left empty)`);
    return hit ?? null;
  };

  // ── handlers: CASPA user ids → CRM users (inactive placeholders for unknown ones, like the earlier imports)
  const users = new Map((await prisma.user.findMany({ where: { legacyCaspaId: { not: null } }, select: { id: true, legacyCaspaId: true } })).map((u) => [u.legacyCaspaId!, u.id]));
  const template = await prisma.user.findFirstOrThrow({ where: { email: { endsWith: "@legacy.sfjbs.invalid" } }, select: { roleId: true } });
  const wanted = new Set([...D.institutes.flatMap((i) => i.assignTo), ...D.spocs.flatMap((s) => [s.handler, s.associate]).filter((x): x is number => !!x)]);
  for (const legacy of wanted) {
    if (users.has(legacy)) continue;
    bump("placeholder users created");
    if (!APPLY) { users.set(legacy, `dry-u${legacy}`); continue; }
    const u = await prisma.user.create({
      data: { tenantId, email: `caspa.${legacy}@legacy.sfjbs.invalid`, firstName: "Legacy user", lastName: String(legacy), isActive: false, roleId: template.roleId, legacyCaspaId: legacy, createdById: siva.id, passwordHash: await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 10) },
      select: { id: true },
    });
    (created.user ??= []).push(u.id);
    users.set(legacy, u.id);
  }

  // ── institutes
  const byCaspa = new Map((await prisma.clientInstitution.findMany({ where: { caspaId: { not: null } }, select: { caspaId: true, clientId: true } })).map((r) => [r.caspaId!, r.clientId]));
  const byName = new Map<string, string>();
  for (const c of await prisma.client.findMany({ where: { deletedAt: null }, select: { id: true, name: true } })) byName.set(c.name.trim().toLowerCase(), c.id);

  const clientOf = new Map<number, string>(); // CASPA institute id → CRM client id
  const newClients: Record<string, unknown>[] = [], newInst: Record<string, unknown>[] = [], newLocs: Record<string, unknown>[] = [];
  const newAssign: Record<string, unknown>[] = [], newDocs: Record<string, unknown>[] = [];
  const existing = new Set<string>();

  for (const i of D.institutes) {
    const inst = {
      caspaId: i.legacyId, instituteTypeId: i.institution.type ? (instTypes.get(i.institution.type) ?? null) : null,
      typeDetail: i.institution.typeDetail, affiliatingUniversity: i.institution.affiliatingUniversity, aisheCode: i.institution.aisheCode,
      aicteId: i.institution.aicteId, ugcStatus: i.institution.ugcStatus, accreditations: i.institution.accreditations, naacGrade: i.institution.naacGrade,
      yearFounded: i.institution.yearFounded, isAutonomous: i.institution.isAutonomous,
      autonomyTill: i.institution.autonomyTill ? new Date(`${i.institution.autonomyTill as string}T00:00:00Z`) : null,
      forWomen: i.institution.forWomen, isMinority: i.institution.isMinority, programmes: i.institution.programmes, levels: i.institution.levels,
      streams: i.institution.streams, cluster: i.institution.cluster, setting: i.institution.setting,
    };
    const core = { shortName: i.shortName, website: i.website, linkedinUrl: i.linkedin, email: i.email, phone: i.phone };
    const exId = byCaspa.get(i.legacyId) ?? byName.get(i.name.trim().toLowerCase());
    if (exId) {
      clientOf.set(i.legacyId, exId);
      existing.add(exId);
      const ex = await prisma.client.findUniqueOrThrow({ where: { id: exId }, include: { institution: true } });
      const { data, before } = fillEmpty(ex as unknown as Record<string, unknown>, core);
      bump(Object.keys(data).length ? "existing clients completed" : "existing clients already complete");
      if (APPLY && Object.keys(data).length) { await prisma.client.update({ where: { id: exId }, data }); filled.push({ model: "client", id: exId, before }); }
      skipped.push({ what: "institute", id: i.legacyId, why: `already in the CRM as "${ex.name}" — empty fields filled, business unit kept` });
      if (ex.institution) {
        const f = fillEmpty(ex.institution as unknown as Record<string, unknown>, inst);
        if (Object.keys(f.data).length) { bump("institution details completed"); if (APPLY) { await prisma.clientInstitution.update({ where: { id: ex.institution.id }, data: f.data }); filled.push({ model: "clientInstitution", id: ex.institution.id, before: f.before }); } }
      } else newInst.push({ id: uuid(), tenantId, clientId: exId, ...real(inst) });
    } else {
      const id = uuid();
      clientOf.set(i.legacyId, id);
      newClients.push({
        id, tenantId, name: i.name, entityType: "INSTITUTION", status: "ACTIVE", businessUnitId: bu.id, ...real(core),
        createdById: siva.id, approvedById: siva.id, approvedAt: new Date(),
      });
      newInst.push({ id: uuid(), tenantId, clientId: id, ...real(inst) });
    }
    const clientId = clientOf.get(i.legacyId)!;
    const isNew = !existing.has(clientId);

    // head office (when the client has no office yet)
    if (isNew || !(await prisma.clientLocation.count({ where: { clientId } }))) {
      if (i.hq.address || i.hq.state || i.hq.lat != null) {
        newLocs.push({
          id: uuid(), clientId, typeId: locTypes.get("HQ") ?? null, addressLine: i.hq.address, state: i.hq.state, district: i.hq.district, city: i.hq.district,
          pincode: i.hq.pincode, isPrimary: true, addedById: siva.id,
          ...(i.hq.lat != null && i.hq.lng != null && { latitude: dec(i.hq.lat), longitude: dec(i.hq.lng) }),
        });
      }
    }
    // who handles it
    const onIt = isNew ? new Set<string>() : new Set((await prisma.clientAssignment.findMany({ where: { clientId, endedAt: null }, select: { userId: true } })).map((a) => a.userId));
    for (const u of i.assignTo) {
      const userId = users.get(u);
      if (!userId || onIt.has(userId)) continue;
      onIt.add(userId);
      newAssign.push({ id: uuid(), clientId, userId, assignedById: siva.id, note: "CASPA B2I import" });
    }
    // reports (one per type + FY)
    const have = isNew ? new Set<string>() : new Set((await prisma.clientDocument.findMany({ where: { clientId }, select: { typeId: true, fy: true } })).map((d) => `${d.typeId}|${d.fy}`));
    for (const d of i.documents) {
      const typeId = docTypes.get(d.type) ?? docTypes.get("OTHER")!;
      if (have.has(`${typeId}|${d.fy}`)) continue;
      have.add(`${typeId}|${d.fy}`);
      newDocs.push({ id: uuid(), clientId, typeId, fy: d.fy, fileKey: d.fileKey, fileName: d.fileName, sourceUrl: d.sourceUrl });
    }
  }
  bump("clients created", newClients.length);
  await insert("client", newClients as never);
  await insert("clientInstitution", newInst as never);
  await insert("clientLocation", newLocs as never);
  await insert("clientAssignment", newAssign as never);
  await insert("clientDocument", newDocs as never);

  // ── SPOCs
  const emailOwner = new Map<string, string>(); // email → clientId of a SPOC that has it
  for (const s of await prisma.clientSpoc.findMany({ where: { email: { not: null } }, select: { email: true, clientId: true } })) emailOwner.set(s.email!.toLowerCase(), s.clientId);
  const exSpocs = existing.size ? await prisma.clientSpoc.findMany({ where: { clientId: { in: [...existing] } }, select: { id: true, clientId: true, email: true, nameKey: true } }) : [];
  const key = (clientId: string, k: string) => `${clientId}|${k}`;
  const seen = new Map<string, string>(); // clientId|email / clientId|nameKey → spoc id
  for (const s of exSpocs) { if (s.email) seen.set(key(s.clientId, s.email.toLowerCase()), s.id); seen.set(key(s.clientId, s.nameKey), s.id); }
  const firstHandler = new Map<string, string>();
  for (const a of newAssign as { clientId: string; userId: string }[]) if (!firstHandler.has(a.clientId)) firstHandler.set(a.clientId, a.userId);

  const newById = new Map<string, Record<string, unknown>>();
  // emails / phones of repeated rows that aren't the SPOC's main ones → the person's contact list
  const extraContacts: { spocId: string; kind: "EMAIL" | "PHONE"; value: string; status?: "GOOD" | "RISKY" | "WRONG" | "UNVERIFIED" }[] = [];
  const newSpocs: Record<string, unknown>[] = [], newNotes: Record<string, unknown>[] = [], newTasks: Record<string, unknown>[] = [];
  const source = sources.get("CASPA_IMPORT") ?? null;
  for (const s of D.spocs) {
    const clientId = clientOf.get(s.clientLegacyId);
    if (!clientId) { skipped.push({ what: "spoc", id: s.legacyId, why: `institute ${s.clientLegacyId} not imported` }); continue; }
    const nameKey = toNameKey(s.firstName, s.lastName);
    const email = s.email?.toLowerCase() ?? null;
    const fields = {
      email, phone: s.phone, phone2: s.phone2, phone3: s.phone3, designation: s.designation, linkedinUrl: s.linkedin,
      state: s.state, district: s.district, city: s.city, pincode: s.pincode, address: s.address, erp: s.erp, seniority: s.seniority,
      callConnected: s.callConnected,
      salesStatusId: look("SALES_STATUS", s.salesStatus),
      roleCategoryId: look("SPOC_ROLE", s.roleCategory),
      decisionAuthorityId: look("DECISION_AUTHORITY", s.decisionAuthority),
    };
    // same email at the institute = same person; same name only when it doesn't bring a different email
    let id = email ? seen.get(key(clientId, email)) : undefined;
    if (!id) {
      const byName = seen.get(key(clientId, nameKey));
      const other = byName ? (newById.get(byName)?.email as string | undefined) : undefined;
      if (byName && !(email && other && other !== email)) id = byName;
    }
    let handlerId: string;
    if (id) {
      // the same person twice at this institute in CASPA → one SPOC: its empty fields filled, the
      // other contact details kept, comments / tasks moved onto it
      bump("duplicate SPOC rows merged into one");
      const kept = newById.get(id);
      handlerId = (kept?.handlerId as string) ?? siva.id;
      if (kept) {
        const extra: string[] = [];
        // every value of the repeated row is kept: empty fields filled; a DIFFERENT value goes into a note
        const shown: Record<string, string | null> = { salesStatusId: s.salesStatus, roleCategoryId: s.roleCategory, decisionAuthorityId: s.decisionAuthority };
        const label: Record<string, string> = {
          email: "email", designation: "designation", linkedinUrl: "LinkedIn", state: "state", district: "district", city: "city", pincode: "pincode",
          address: "address", erp: "ERP", seniority: "level", callConnected: "call connected", salesStatusId: "sales status", roleCategoryId: "role", decisionAuthorityId: "decision authority",
        };
        const otherName = [s.firstName, s.lastName].filter(Boolean).join(" ");
        if (toNameKey(s.firstName, s.lastName) !== kept.nameKey) extra.push(`name ${otherName}`);
        for (const [k, v] of Object.entries(real(fields))) {
          if (empty(kept[k])) kept[k] = v;
          else if (k === "email" && String(kept[k]).toLowerCase() !== String(v).toLowerCase()) extraContacts.push({ spocId: id, kind: "EMAIL", value: String(v), status: emailCheck(s.emailCheck) });
          else if (label[k] && !k.startsWith("phone") && String(kept[k]).toLowerCase() !== String(v).toLowerCase()) extra.push(`${label[k]} ${shown[k] ?? String(v)}`);
        }
        for (const p of [s.phone, s.phone2, s.phone3].filter((x): x is string => !!x)) {
          if ([kept.phone, kept.phone2, kept.phone3].includes(p)) continue;
          const slot = (["phone", "phone2", "phone3"] as const).find((k) => empty(kept[k]));
          if (slot) kept[slot] = p; else extraContacts.push({ spocId: id, kind: "PHONE", value: p });
        }
        if (empty(kept.latitude) && s.lat != null && s.lng != null) Object.assign(kept, { latitude: dec(s.lat), longitude: dec(s.lng) });
        if (extra.length) { bump("merged rows with a different designation / status … (kept in a note)"); newNotes.push({ id: uuid(), clientId, spocId: id, authorId: handlerId, content: `CASPA also had for this person: ${extra.join(", ")}` }); }
      }
    } else {
      if (email && emailOwner.has(email)) bump("SPOCs also at another client (same person)");
      handlerId = (s.handler && users.get(s.handler)) || (s.associate && users.get(s.associate)) || firstHandler.get(clientId) || siva.id;
      id = uuid();
      const row: Record<string, unknown> = {
        id, tenantId, clientId, firstName: s.firstName.slice(0, 100), lastName: s.lastName?.slice(0, 100) ?? null, nameKey,
        ...real(fields),
        ...(email && emailCheck(s.emailCheck) !== "UNVERIFIED" && { emailStatus: emailCheck(s.emailCheck) === "WRONG" ? "BAD" : emailCheck(s.emailCheck) }),
        ...(s.lat != null && s.lng != null && { latitude: dec(s.lat), longitude: dec(s.lng) }),
        ...(s.roleAsName && { reviewFlag: true, reviewReason: "No real name (role / designation used) — find the person's name" }),
        handlerId, addedById: handlerId, businessUnitId: bu.id, serviceLineId: sls.get(s.serviceLine)!,
        sourceId: source, approvalStatus: "APPROVED", approvedById: siva.id, approvedAt: new Date(),
      };
      newSpocs.push(row);
      newById.set(id, row);
      if (email) emailOwner.set(email, clientId);
    }
    if (email) seen.set(key(clientId, email), id);
    seen.set(key(clientId, nameKey), id);
    for (const n of s.comments) newNotes.push({ id: uuid(), clientId, spocId: id, authorId: handlerId, content: n.text, ...(stamp(n.at) && { createdAt: stamp(n.at)! }) });
    for (const t of s.tasks) {
      if (!t.task_name) continue;
      const st = (t.status ?? "").toLowerCase();
      const status = st.startsWith("close") || st === "done" || st === "completed" ? "DONE" : st.includes("progress") ? "IN_PROGRESS" : "OPEN";
      newTasks.push({
        id: uuid(), tenantId, clientId, spocId: id, kind: /call|wa\b|whatsapp/i.test(t.task_name) ? "CALL" : "TASK", title: t.task_name.slice(0, 300),
        dueAt: istDate(t.task_date, t.task_time), status, assigneeId: handlerId, createdById: handlerId, closeNote: t.close_note,
        ...(status === "DONE" && { closedAt: stamp(t.closed_at) ?? new Date(), closedById: handlerId }),
        ...(stamp(t.created_at) && { createdAt: stamp(t.created_at)! }),
      });
    }
  }
  bump("SPOCs flagged: no real name", newSpocs.filter((s) => s.reviewFlag).length);
  await insert("clientSpoc", newSpocs as never);
  await insert("clientNote", newNotes as never);
  await insert("workTask", newTasks as never);

  // new SPOCs → their Person (person.service merge rules)
  if (APPLY && newSpocs.length) bump("SPOCs linked to people", await linkSpocPersons(newSpocs.map((s) => s.id as string)));
  // (the main email / phones / LinkedIn became contacts by the database trigger when the person was linked)
  bump("extra emails / phones kept in contact lists", extraContacts.length);
  if (APPLY && extraContacts.length) {
    const owner = new Map((await prisma.clientSpoc.findMany({ where: { id: { in: [...new Set(extraContacts.map((c) => c.spocId))] } }, select: { id: true, tenantId: true, personId: true } })).map((s) => [s.id, s]));
    for (const c of extraContacts) await addContacts(prisma, owner.get(c.spocId)!, [{ kind: c.kind, value: c.value, status: c.status }], { source: "CASPA_IMPORT" });
  }

  for (const p of D.problems) skipped.push({ what: p.what ?? "institute row", id: p.id, why: p.why });
  console.log(`\n${APPLY ? "APPLIED" : "DRY RUN — nothing written"}`);
  for (const [k, v] of Object.entries(count).sort()) console.log(`  ${String(v).padStart(6)}  ${k}`);
  console.log(`  ${String(skipped.length).padStart(6)}  rows to check by hand — imported, see the report`);
  fs.mkdirSync(path.join(DIR, "reports"), { recursive: true });
  const file = path.join(DIR, "reports", `b2i-${APPLY ? "import" : "dryrun"}-${new Date().toISOString().slice(0, 19).replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify({ applied: APPLY, at: new Date().toISOString(), count, created, filled, skipped }, null, 1));
  console.log(`report: ${file}`);
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    fs.mkdirSync(path.join(DIR, "reports"), { recursive: true });
    const file = path.join(DIR, "reports", `FAILED-b2i-${APPLY ? "import" : "dryrun"}-${new Date().toISOString().slice(0, 19).replace(/[:.]/g, "-")}.json`);
    fs.writeFileSync(file, JSON.stringify({ applied: APPLY, failed: String(e), count, created, filled, skipped }, null, 1));
    console.error(`partial report (undo list): ${file}`);
    process.exit(1);
  });
