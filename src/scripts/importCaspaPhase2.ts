// File: importCaspaPhase2.ts
// Path: src/scripts/importCaspaPhase2.ts
//
// Second CASPA pass: the things that hang off the CSR clients/SPOCs brought in by
// importCaspaSheets.ts — users, meetings, email + WhatsApp campaigns and their send history.
//   npx tsx src/scripts/importCaspaPhase2.ts            # dry run
//   npx tsx src/scripts/importCaspaPhase2.ts --apply    # write
//
// Same rules as pass 1: match first, never overwrite a CRM value, bulk insert with createMany,
// and re-running is safe (everything already in is matched and skipped).

import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import bcrypt from "bcrypt";
import prisma from "@/utils/prisma/client";
import { runInTenant } from "@/utils/prisma/tenant";

const APPLY = process.argv.includes("--apply");
const DIR = path.resolve(__dirname, "../../data-import");
const P = JSON.parse(fs.readFileSync(path.join(DIR, "normalized/phase2.json"), "utf8")) as {
  meetings: any[]; camps: any[]; status: any[]; waCampaigns: any[]; waLog: any[]; users: any[];
};

const count: Record<string, number> = {};
const bump = (k: string, n = 1) => (count[k] = (count[k] ?? 0) + n);
const skipped: { what: string; id: unknown; why: string }[] = [];
const uuid = () => crypto.randomUUID();
const dt = (v?: string | null) => { if (!v) return null; const d = new Date(v); return isNaN(d.getTime()) ? null : d; };
const CHUNK = 1000;

async function main() {
  const siva = await prisma.user.findUniqueOrThrow({ where: { email: "siva.sarathy@sfjbs.com" }, select: { id: true, tenantId: true } });
  await runInTenant(siva.tenantId, () => run(siva));
}

async function run(siva: { id: string; tenantId: string }) {
  const tenantId = siva.tenantId;
  const buf: Record<string, any[]> = { user: [], task: [], meeting: [], campaign: [], recipient: [] };
  const flushOrder: [string, string][] = [
    ["user", "user"], ["campaign", "campaign"], ["task", "workTask"], ["meeting", "meetingDetail"], ["recipient", "campaignRecipient"],
  ];
  const flush = async (key: string, delegate: string) => {
    const rows = buf[key] ?? [];
    if (!rows.length) return;
    for (let i = 0; i < rows.length; i += CHUNK) {
      await (prisma as any)[delegate].createMany({ data: rows.slice(i, i + CHUNK), skipDuplicates: true });
      console.log(`    ${key}: ${Math.min(i + CHUNK, rows.length)}/${rows.length}`);
    }
    rows.length = 0;
  };

  // ── reference data
  const template = await prisma.user.findFirstOrThrow({ where: { email: { endsWith: "@legacy.sfjbs.invalid" } }, select: { roleId: true } });
  const users = new Map<number, string>();
  const emailTaken = new Set<string>();
  for (const u of await prisma.user.findMany({ select: { id: true, email: true, legacyCaspaId: true } })) {
    if (u.legacyCaspaId != null) users.set(u.legacyCaspaId, u.id);
    emailTaken.add(u.email.toLowerCase());
  }
  const clientByLegacy = new Map<number, string>();
  for (const c of await prisma.client.findMany({ where: { legacyCaspaId: { not: null } }, select: { id: true, legacyCaspaId: true } }))
    clientByLegacy.set(c.legacyCaspaId!, c.id);
  const spocByLegacy = new Map<number, { id: string; clientId: string }>();
  for (const s of await prisma.clientSpoc.findMany({ where: { legacyCaspaId: { not: null } }, select: { id: true, clientId: true, legacyCaspaId: true } }))
    spocByLegacy.set(s.legacyCaspaId!, { id: s.id, clientId: s.clientId });
  console.log(`  known: ${users.size} users, ${clientByLegacy.size} clients, ${spocByLegacy.size} spocs`);

  // ── users (identity only; no CASPA passwords are read or copied — every account gets a random one)
  const hash = APPLY ? await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 10) : "dry";
  for (const u of P.users) {
    if (users.has(u.legacyId)) { bump("users already in CRM"); continue; }
    if (!u.email || emailTaken.has(u.email)) { bump("users skipped (email already used)"); continue; }
    emailTaken.add(u.email);
    const [first, ...rest] = (u.fullName ?? "").split(/\s+/).filter(Boolean);
    const id = uuid();
    users.set(u.legacyId, id);
    bump("users created");
    if (APPLY)
      buf.user!.push({
        id, tenantId, email: u.email, firstName: first || "Unknown", lastName: rest.join(" ") || "-",
        isActive: !!u.active, roleId: template.roleId, legacyCaspaId: u.legacyId, createdById: siva.id,
        passwordHash: hash,
      });
  }
  if (APPLY) { console.log("  writing users …"); await flush("user", "user"); }

  // ── meetings → WorkTask(kind MEETING) + MeetingDetail
  const seenTask = new Set(
    (await prisma.workTask.findMany({ where: { kind: "MEETING" }, select: { clientId: true, spocId: true, dueAt: true } }))
      .map((t) => `${t.clientId}|${t.spocId ?? ""}|${t.dueAt?.toISOString() ?? ""}`),
  );
  for (const m of P.meetings) {
    const clientId = clientByLegacy.get(m.clientLegacyId);
    if (!clientId) { skipped.push({ what: "meeting", id: m.legacyId, why: `client ${m.clientLegacyId} not in CRM` }); bump("meetings skipped (no client)"); continue; }
    const spoc = m.spocLegacyId == null ? undefined : spocByLegacy.get(m.spocLegacyId);
    const dueAt = dt(m.date && m.time ? `${String(m.date).slice(0, 10)}T${String(m.time).padStart(8, "0")}+05:30` : m.date);
    const key = `${clientId}|${spoc?.id ?? ""}|${dueAt?.toISOString() ?? ""}`;
    if (seenTask.has(key)) { bump("meetings already in CRM"); continue; }
    seenTask.add(key);
    const st = (m.meetingStatus ?? "").toLowerCase();
    const status = st.includes("complet") ? "DONE" : st.includes("cancel") ? "DONE" : "OPEN";
    const owner = users.get(m.addedBy) ?? siva.id;
    const taskId = uuid();
    bump("meetings added");
    if (!APPLY) continue;
    buf.task!.push({
      id: taskId, tenantId, clientId, spocId: spoc?.id ?? null, kind: "MEETING",
      title: `Meeting${m.category ? ` — ${m.category}` : ""}`.slice(0, 300),
      notes: m.notes, dueAt, status, assigneeId: owner, createdById: owner,
      ...(status === "DONE" && { closedAt: dt(m.approvalDate) ?? dueAt ?? new Date(), closedById: owner }),
      ...(dt(m.addedDate) && { createdAt: dt(m.addedDate)! }),
    });
    buf.meeting!.push({
      id: uuid(), taskId, mode: m.mode, link: m.link, attendeeCount: m.attendeeCount,
      clientAttendeeNames: m.clientAttendeeNames, clientAttendeeEmails: m.clientAttendeeEmails,
      minutes: m.minutes ?? [], meetingStatus: m.meetingStatus, category: m.category,
      revenueGenerated: m.revenueGenerated, revenueAmountRs: m.amount == null ? null : m.amount,
      proposalStatus: m.proposalStatus, proposalDate: dt(m.proposalDate),
      approvalStatus: m.approvalStatus, approvedById: users.get(m.approvedBy) ?? null, approvedAt: dt(m.approvalDate),
      notes: m.salesPitch, visitAddress: m.visitAddress, visitPincode: m.visitPincode,
      visitLat: m.visitLat, visitLng: m.visitLng, visitAt: dt(m.visitAt),
      mouStartDate: dt(m.mouStartDate), mouEndDate: dt(m.mouEndDate), creditSignedDate: dt(m.creditSignedDate),
      studentCount: m.studentCount, courses: m.courseName ? [m.courseName] : [],
      semesters: m.semester ? [m.semester] : [], credits: m.credit ? [m.credit] : [],
    });
  }
  if (APPLY) { console.log("  writing meetings …"); await flush("task", "workTask"); await flush("meeting", "meetingDetail"); }

  // ── campaigns: group the per-recipient rows into one campaign per name/number, per channel
  const campByKey = new Map<string, string>();
  for (const c of await prisma.campaign.findMany({ select: { id: true, name: true, campaignNo: true, channel: true } }))
    campByKey.set(`${c.channel}|${c.name}|${c.campaignNo ?? ""}`, c.id);
  const ensureCampaign = (channel: "EMAIL" | "WHATSAPP", name: string, no: string | null, extra: any = {}) => {
    const key = `${channel}|${name}|${no ?? ""}`;
    const hit = campByKey.get(key);
    if (hit) return hit;
    const id = uuid();
    campByKey.set(key, id);
    bump(`campaigns added (${channel.toLowerCase()})`);
    if (APPLY) buf.campaign!.push({ id, tenantId, name: name.slice(0, 200), campaignNo: no, channel, status: "DONE", audience: {}, createdById: extra.createdById ?? siva.id, ...extra });
    return id;
  };

  // status rows carry the real engagement; index them by spoc+campaign so the recipient gets its events
  const statusBySpocCamp = new Map<string, any>();
  for (const s of P.status) statusBySpocCamp.set(`${s.spocLegacyId}|${s.campaignName ?? ""}|${s.campaignNo ?? ""}`, s);

  const STAGE = ["FRESH", "FU1", "FU2", "FU3", "FU4", "FU5"] as const;
  const seenRecip = new Set<string>();
  for (const r of P.camps) {
    const spoc = spocByLegacy.get(r.spocLegacyId);
    if (!spoc) { bump("campaign rows skipped (spoc not in CRM)"); continue; }
    const name = r.campaignName ?? r.templateName ?? "CASPA campaign";
    const campaignId = ensureCampaign("EMAIL", name, r.campaignNo, { createdById: users.get(r.createdBy) ?? siva.id, dispatchedAt: dt(r.lastSentAt) });
    const stage = STAGE[Math.min(Math.max(r.followUpStage ?? 0, 0), 5)]!;
    const k = `${campaignId}|${spoc.id}|${stage}`;
    if (seenRecip.has(k)) { bump("campaign rows skipped (duplicate stage)"); continue; }
    seenRecip.add(k);
    const ev = statusBySpocCamp.get(`${r.spocLegacyId}|${r.campaignName ?? ""}|${r.campaignNo ?? ""}`) ?? {};
    const status = ev.repliedAt ? "REPLIED" : ev.clickedAt ? "CLICKED" : ev.openedAt ? "OPENED" : ev.bouncedAt ? "BOUNCED"
      : ev.deliveredAt ? "DELIVERED" : (r.lastSentAt || ev.sentAt) ? "SENT" : "PENDING";
    bump(`campaign recipients added (${status.toLowerCase()})`);
    if (APPLY)
      buf.recipient!.push({
        id: uuid(), campaignId, spocId: spoc.id, clientId: spoc.clientId, stage, status,
        email: r.email, senderEmail: r.senderEmail ?? ev.senderEmail ?? null,
        providerMessageId: r.providerMessageId ?? ev.providerMessageId ?? null,
        sentAt: dt(r.lastSentAt) ?? dt(ev.sentAt), deliveredAt: dt(ev.deliveredAt), openedAt: dt(ev.openedAt),
        repliedAt: dt(ev.repliedAt), lastEventAt: dt(ev.lastEventAt),
        ...(dt(r.createdAt) && { createdAt: dt(r.createdAt)! }),
      });
  }

  // ── WhatsApp
  const waName = new Map<number, any>(P.waCampaigns.map((w: any) => [w.legacyId, w]));
  for (const w of P.waLog) {
    const spoc = spocByLegacy.get(w.spocLegacyId);
    if (!spoc) { bump("wa rows skipped (spoc not in CRM)"); continue; }
    const meta = waName.get(w.campaignLegacyId);
    const campaignId = ensureCampaign("WHATSAPP", meta?.name ?? meta?.code ?? `WA campaign ${w.campaignLegacyId}`, meta?.code ?? null, { createdById: users.get(meta?.createdBy) ?? siva.id });
    const k = `${campaignId}|${spoc.id}|FRESH`;
    if (seenRecip.has(k)) { bump("wa rows skipped (duplicate)"); continue; }
    seenRecip.add(k);
    const state = (w.state ?? "").toLowerCase();
    const status = state.includes("read") ? "OPENED" : state.includes("deliver") ? "DELIVERED" : state.includes("fail") || w.error ? "FAILED" : w.sentAt ? "SENT" : "PENDING";
    bump(`wa recipients added (${status.toLowerCase()})`);
    if (APPLY)
      buf.recipient!.push({
        id: uuid(), campaignId, spocId: spoc.id, clientId: spoc.clientId, stage: "FRESH", status,
        phone: w.phone, providerMessageId: w.providerMessageId, sentAt: dt(w.sentAt), lastEventAt: dt(w.sentAt),
      });
  }
  if (APPLY) {
    console.log("  writing campaigns …");
    await flush("campaign", "campaign");
    await flush("recipient", "campaignRecipient");
  }

  console.log(`\n${APPLY ? "APPLIED" : "DRY RUN — nothing written"}`);
  for (const [k, v] of Object.entries(count).sort()) console.log(`  ${String(v).padStart(6)}  ${k}`);
  console.log(`  ${String(skipped.length).padStart(6)}  rows skipped / to check by hand`);
  fs.mkdirSync(path.join(DIR, "reports"), { recursive: true });
  const file = path.join(DIR, "reports", `phase2-${APPLY ? "import" : "dryrun"}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.json`);
  fs.writeFileSync(file, JSON.stringify({ applied: APPLY, at: new Date().toISOString(), count, skipped }, null, 1));
  console.log(`report: ${file}`);
  void flushOrder;
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
