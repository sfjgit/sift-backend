// File: campaignAssign.controller.ts
// Path: src/controller/campaignAssign.controller.ts
//
// E4 — CASPA's Create & Assign Campaign (enrichment_management.php ?ajax=campaign_assign, with the dashboard's
// ?api=campaign_meta and ?api=camp_block in view_spoc_csr_dashboard.php). The person ticks SPOCs, picks a
// category (CSR / KaaS / TaaS), a campaign date (Mon–Fri, not a holiday), a time and the content (a stored
// template, each SPOC's saved personalised mails, or text typed in), and sift:
//   1. checks each SPOC — first failing rule wins, grouped "why not" like campaignAssignWhyNot():
//      e-mail present and validated · in the person's scope · not in a campaign THEY made in the last
//      5 days (Resend overrides) · sales status not In Discussion / Proposal Shared / Closed Won ·
//      camp_block: one campaign per SPOC per date, two full working days between two campaign dates,
//      and once every sender domain of this person (this service line) has mailed the SPOC, no more;
//   2. spreads the SPOCs over the person's sender mailboxes for this BU + service line (+ generic /
//      personalised): 50 SPOCs per mailbox per day, 3 per mailbox to one company domain per day, a
//      domain that mailed the same client the day before / after is skipped, a SPOC mailed before gets a
//      DIFFERENT mailbox than last time; senders interleaved by domain, rotating from after the last one
//      this person used;
//   3. names it Sendgrid-CSR-<category>__NNN_YYYY_MM_DD, times it after the last one of that series that
//      day (+15 min, +2 when that one had ≤5 SPOCs), creates it with its recipients, and opens the 4-level
//      approval (E10). sift never sends — n8n pulls the approved SPOCs when the time comes.
// Holidays (CASPA tbl_holidays) are kept here too: weekends and these days can't carry a campaign.

import { Request, Response } from "express";
import { CampaignStage, Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { ApiError } from "@/utils/httpError";
import { scopeOf } from "@/controller/spoc.controller";
import { assertBuCreator, createApproval } from "@/controller/campaignApproval.controller";
import { DocError, parseCampaignDoc } from "@/services/campaignDoc.service";

const SENDER_LIMIT = 50; // SPOCs per sender mailbox per campaign date
const DOMAIN_CAP = 3; // per sender mailbox, to one recipient company domain, per day
const REPEAT_GAP_DAYS = 5; // the same person may re-campaign a SPOC once this many days have passed
const SALES_BLOCK = ["In Discussion", "Proposal Shared", "Closed Won"];
const STAGES: CampaignStage[] = ["FRESH", "FU1", "FU2", "FU3", "FU4", "FU5"];
const CATEGORY = z.enum(["CSR", "KaaS", "TaaS"]);
const YMD = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const HM = z.string().regex(/^\d{2}:\d{2}$/);

// ── dates: plain YYYY-MM-DD strings, India time
const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const dow = (ymd: string) => new Date(`${ymd}T00:00:00Z`).getUTCDay();
const istNow = () => new Date(Date.now() + 5.5 * 3600e3);
const istToday = () => istNow().toISOString().slice(0, 10);
const istHM = () => {
  // "now" rounded UP to the next whole minute, like roundUpToNextMinute()
  const d = istNow();
  const m = d.getUTCHours() * 60 + d.getUTCMinutes() + (d.getUTCSeconds() || d.getUTCMilliseconds() ? 1 : 0);
  return hm(m);
};
const hm = (mins: number) => `${String(Math.floor(mins / 60) % 24).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const atIst = (ymd: string, t: string) => new Date(`${ymd}T${t}:00+05:30`);
const isAdmin = (req: Request) => req.user.isSuperAdmin || !!req.permissions?.["outreach.manage"];

async function holidaySet(tenantId: string) {
  const from = addDays(istToday(), -400), to = addDays(istToday(), 400);
  const rows = await prisma.holiday.findMany({
    where: { tenantId, date: { gte: new Date(from), lte: new Date(to) } },
    select: { date: true, name: true },
    orderBy: { date: "asc" },
  });
  return new Map(rows.map((r) => [r.date.toISOString().slice(0, 10), r.name ?? ""]));
}
const working = (ymd: string, hol: Map<string, string>) => dow(ymd) !== 0 && dow(ymd) !== 6 && !hol.has(ymd);
const nonWorkingWhy = (ymd: string, hol: Map<string, string>) =>
  dow(ymd) === 0 ? "a Sunday" : dow(ymd) === 6 ? "a Saturday" : hol.has(ymd) ? `a public holiday${hol.get(ymd) ? ` (${hol.get(ymd)})` : ""}` : null;
/** the date plus 2 working days each side (the days off in between too) — b2ispoc_cbWindow */
function spacingWindow(date: string, hol: Map<string, string>) {
  const out = new Set([date]);
  for (const dir of [-1, 1]) {
    let d = date, n = 0, g = 0;
    while (n < 2 && g++ < 40) {
      d = addDays(d, dir);
      out.add(d);
      if (working(d, hol)) n++;
    }
  }
  return out;
}
function nextAllowed(from: string, dates: Set<string>, hol: Map<string, string>) {
  let d = from;
  for (let g = 0; g < 120; g++, d = addDays(d, 1)) {
    if (!working(d, hol)) continue;
    if (![...spacingWindow(d, hol)].some((w) => dates.has(w))) return d;
  }
  return "";
}
const domainOf = (email: string | null | undefined) => {
  const e = String(email ?? "").trim().toLowerCase();
  return e.includes("@") ? e.slice(e.lastIndexOf("@") + 1) : "";
};
const keysOf = (domain: string | null | undefined, email: string | null | undefined) =>
  [String(domain ?? "").trim().toLowerCase(), domainOf(email)].filter(Boolean);

// ── the person's sender pool for a BU + service line (+ template type) — senderScope()
type Sender = { email: string; domain: string };
async function senderPool(tenantId: string, ownerId: string, serviceLine: string, templateType: string | null) {
  const rows = await prisma.senderMailbox.findMany({
    where: { tenantId, ownerId, isActive: true, email: { contains: "@" } },
    select: { email: true, domain: true, businessUnit: true, serviceLine: true, templateType: true },
    orderBy: { email: "asc" },
  });
  const seen = new Set<string>();
  const list: Sender[] = [];
  for (const r of rows) {
    if (!["B2B", "CSR", "ENTERPRISE"].includes((r.businessUnit ?? "").toUpperCase())) continue; // the B2B BU's mailboxes only (CASPA called it CSR / Enterprise)
    if ((r.serviceLine ?? "").toUpperCase() !== serviceLine.toUpperCase()) continue;
    if (templateType && ![templateType, "both"].includes((r.templateType ?? "personal").toLowerCase())) continue;
    const e = r.email.trim().toLowerCase();
    if (seen.has(e)) continue;
    seen.add(e);
    list.push({ email: e, domain: (r.domain || domainOf(e)).toLowerCase() });
  }
  // d1-e1, d2-e1, d3-e1, d1-e2 … — interleaveSendersByDomain()
  const byDom = new Map<string, Sender[]>();
  for (const s of list) byDom.set(s.domain, [...(byDom.get(s.domain) ?? []), s]);
  if (byDom.size < 2) return list;
  const out: Sender[] = [];
  const max = Math.max(...[...byDom.values()].map((l) => l.length));
  for (let i = 0; i < max; i++) for (const l of byDom.values()) { const x = l[i]; if (x) out.push(x); }
  return out;
}

// ── what is already on the calendar for these SPOCs
type Hist = { spocId: string; campaignId: string; name: string; createdById: string; date: string; sender: string | null; at: Date };
async function historyOf(tenantId: string, spocIds: string[]) {
  if (!spocIds.length) return [] as Hist[];
  return prisma.$queryRaw<Hist[]>`
    SELECT r."spocId", c.id AS "campaignId", c.name, c."createdById",
           coalesce(c."campaignDate", (c."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date)::text AS date,
           lower(trim(r."senderEmail")) AS sender, max(r."createdAt") AS at
      FROM "CampaignRecipient" r JOIN "Campaign" c ON c.id = r."campaignId"
     WHERE c."tenantId" = ${tenantId} AND c.channel = 'EMAIL' AND c.status <> 'CANCELLED' AND r."spocId" = ANY(${spocIds})
     GROUP BY 1, 2, 3, 4, 5, 6`;
}

// ── 1. the checks (camp_block + campaignAssignWhyNot), shared by /check and the create
const checkBody = z.object({
  spocIds: z.array(z.string().uuid()).min(1).max(5000),
  date: YMD,
  category: CATEGORY,
  resend: z.boolean().optional(),
  /** personal: each SPOC needs a saved personalised mail set for this category */
  mode: z.enum(["template", "personal", "manual"]).optional(),
});
type Reason = { key: string; reason: string; count: number; names: string[]; campaigns: string[] };

async function runChecks(req: Request, b: z.infer<typeof checkBody>) {
  const tenantId = req.user.tenantId, me = req.user.id;
  const hol = await holidaySet(tenantId);
  const ids = [...new Set(b.spocIds)];
  const [spocs, inScope, hist, pool, ptpl] = await Promise.all([
    prisma.clientSpoc.findMany({
      where: { id: { in: ids } },
      select: {
        id: true, firstName: true, lastName: true, email: true, emailStatus: true, clientId: true, designation: true,
        salesStatus: { select: { label: true } }, client: { select: { name: true } },
      },
    }),
    prisma.clientSpoc.findMany({ where: { AND: [{ id: { in: ids } }, await scopeOf(req)] }, select: { id: true } }),
    historyOf(tenantId, ids),
    senderPool(tenantId, me, b.category, null),
    // every mode: the list marks who already has saved mails (CASPA's Template column)
    prisma.personalTemplate.findMany({
      where: { spocId: { in: ids }, category: b.category },
      select: { id: true, spocId: true },
      orderBy: { updatedAt: "asc" },
    }),
  ]);
  const scoped = new Set(inScope.map((s) => s.id));
  const saved = new Map(ptpl.map((p) => [p.spocId, p.id])); // the newest set wins
  const bySpoc = new Map<string, Hist[]>();
  for (const h of hist) bySpoc.set(h.spocId, [...(bySpoc.get(h.spocId) ?? []), h]);
  // the sender domains each SPOC has had (any campaign) — for "all your domains already mailed it"
  const boxDomain = new Map(
    (await prisma.senderMailbox.findMany({ where: { tenantId }, select: { email: true, domain: true } })).map((m) => [m.email.toLowerCase(), m.domain.toLowerCase()]),
  );
  const win = spacingWindow(b.date, hol);
  const gapFrom = addDays(b.date, -REPEAT_GAP_DAYS); // "campaign_date > date - 5 days"

  const groups = new Map<string, Reason>();
  const blocks: Record<string, string> = {};
  const ok: string[] = [];
  const add = (id: string, key: string, reason: string, name: string, camps: string[] = [], line?: string) => {
    const g = groups.get(key) ?? { key, reason, count: 0, names: [], campaigns: [] };
    g.count++;
    if (g.names.length < 8) g.names.push(name);
    for (const c of camps) if (!g.campaigns.includes(c)) g.campaigns.push(c);
    groups.set(key, g);
    blocks[id] = line ?? reason;
  };
  const found = new Map(spocs.map((s) => [s.id, s]));
  for (const id of ids) {
    const s = found.get(id);
    if (!s) {
      add(id, "missing", "SPOC not found", `SPOC ${id.slice(0, 8)}`);
      continue;
    }
    const nm = [s.firstName, s.lastName].filter(Boolean).join(" ") || "(no name)";
    const h = bySpoc.get(id) ?? [];
    if (!s.email?.includes("@")) { add(id, "email", "no email", nm); continue; }
    if (s.emailStatus !== "GOOD") { add(id, "valid", "email not validated", nm); continue; }
    if (!req.user.isSuperAdmin && !scoped.has(id)) { add(id, "scope", "client not assigned to you", nm); continue; }
    const mine = h.filter((x) => x.createdById === me && x.date > gapFrom);
    if (!b.resend && mine.length) {
      const camps = [...new Set(mine.map((x) => x.name))];
      add(id, "dup", `already in a campaign you created in the last ${REPEAT_GAP_DAYS} days (campaign date) — wait until the gap is over, or Resend`, nm, camps);
      continue;
    }
    const st = s.salesStatus?.label?.trim() ?? "";
    if (SALES_BLOCK.includes(st)) { add(id, "sales", `sales status is ${st}`, nm); continue; }
    // camp_block: one campaign per date, two full working days between two campaign dates
    const dates = new Set(h.map((x) => x.date));
    const hit = [...dates].sort().find((d) => win.has(d));
    if (hit) {
      if (hit === b.date) {
        const cn = h.find((x) => x.date === hit)?.name ?? "";
        add(id, "sameday", "already in a campaign on this date", nm, [cn], `Already in campaign ${cn} on ${hit}`);
      } else {
        const nx = nextAllowed(b.date, dates, hol);
        add(id, "spacing", "campaign within two working days of this date", nm, [], `Campaign on ${hit} — two full working days needed${nx ? `; next allowed ${nx}` : ""}`);
      }
      continue;
    }
    // every sender domain this person holds for the line has already mailed this SPOC
    if (pool.length && h.length) {
      const used = new Set<string>();
      for (const x of h) for (const k of keysOf(x.sender ? boxDomain.get(x.sender) : null, x.sender)) used.add(k);
      if (pool.every((p) => keysOf(p.domain, p.email).some((k) => used.has(k)))) {
        add(id, "domains", `all your sender domains for ${b.category} already mailed this SPOC`, nm);
        continue;
      }
    }
    if (b.mode === "personal" && !saved.has(id)) {
      add(id, "ptpl", `no saved personalised mails for ${b.category} (write them in Templates first)`, nm);
      continue;
    }
    ok.push(id);
  }
  const reasons = [...groups.values()].sort((a, c) => c.count - a.count);
  return { ok, blocks, saved, reasons, spocs: found, hist: bySpoc, pool, hol, boxDomain };
}

export const checkAssign = async (req: Request, res: Response) => {
  const b = req.validatedBody as z.infer<typeof checkBody>;
  const r = await runChecks(req, b);
  const why = nonWorkingWhy(b.date, r.hol);
  res.json({
    success: true,
    data: { ok: r.ok.length, blocks: r.blocks, saved: Object.fromEntries(r.saved), reasons: r.reasons, dateBlocked: why ? `${b.date} is ${why}` : null },
  });
};
export const checkAssignBody = checkBody;

// ── 2. the name and the time slot
async function nameAndTime(tenantId: string, category: string, date: string, picked: string | null) {
  const prefix = `Sendgrid-CSR-${category}__`;
  const fd = date.replace(/-/g, "_");
  const same = await prisma.campaign.findMany({
    where: { tenantId, name: { startsWith: prefix } },
    select: { name: true, campaignDate: true, campaignTime: true, _count: { select: { recipients: { where: { stage: "FRESH" } } } } },
  });
  let next = 1;
  const re = new RegExp(`^${prefix.replace(/[-_]/g, (c) => `\\${c}`)}(\\d{3})_${fd}$`);
  for (const c of same) {
    const m = c.name.match(re);
    if (m && Number(m[1]) >= next) next = Number(m[1]) + 1;
  }
  const name = `${prefix}${String(next).padStart(3, "0")}_${fd}`;
  // the series' slots that day: each takes +15 min, +2 when it had 1–5 SPOCs (getNextCampaignTime)
  const slots = same
    .filter((c) => c.campaignDate?.toISOString().slice(0, 10) === date && c.campaignTime)
    .map((c) => ({ at: mins(c.campaignTime!), gap: c._count.recipients >= 1 && c._count.recipients <= 5 ? 2 : 15 }))
    .sort((a, c) => a.at - c.at);
  const now = date === istToday() ? mins(istHM()) : 0;
  let t: number;
  if (picked) {
    // a picked time moves past any slot of the series it would collide with
    t = mins(picked);
    for (const s of slots) if (t >= s.at && t < s.at + s.gap) t = s.at + s.gap;
  } else {
    const last = slots[slots.length - 1];
    t = last ? last.at + last.gap : now || 10 * 60;
    if (date === istToday() && t < now) t = now;
  }
  return { name, time: hm(Math.min(t, 23 * 60 + 59)) };
}

// ── 3. create & assign
const assignBody = checkBody.extend({
  time: HM.optional(),
  templateType: z.enum(["generic", "personal"]).optional(),
  mode: z.enum(["template", "personal", "manual"]),
  templateId: z.string().uuid().optional(),
  /** manual: the main mail and, optionally, follow-ups 1–5 */
  messages: z
    .array(z.object({ stage: z.enum(["FRESH", "FU1", "FU2", "FU3", "FU4", "FU5"]), subject: z.string().trim().max(500).optional(), body: z.string().trim().min(1).max(50000) }))
    .max(6)
    .optional(),
  /** CSR coverage track (CASPA outreach_track) */
  outreachTrack: z.enum(["SKILLING", "PLACEMENT"]).optional(),
  /** a file sent with the mail (brochure / deck) — the path n8n / S3 serves it from */
  attachmentPath: z.string().trim().max(500).optional(),
});
export const createAssignBody = assignBody;

export const createAssign = async (req: Request, res: Response) => {
  const r = await assignCampaign(req, req.validatedBody as z.infer<typeof assignBody>);
  res.status(r.campaign ? 201 : 200).json({ success: true, data: r });
};

/** Create & Assign for the person behind req — the handler above, and ⚡ Auto-Campaign (F4: one campaign per
 *  sales person, one approval level, marked as its own source). */
export async function assignCampaign(req: Request, b: z.infer<typeof assignBody>, opts: { oneLevel?: boolean; source?: string } = {}) {
  const tenantId = req.user.tenantId, me = req.user.id;
  if (b.date < istToday()) throw ApiError(400, "The campaign date is in the past", "PAST_DATE");

  // the content first — nothing is checked against a campaign that has nothing to send
  let messages: { stage: CampaignStage; subject: string | null; body: string }[] = [];
  let templateName = "manual";
  if (b.mode === "template") {
    if (!b.templateId) throw ApiError(400, "Pick a template", "NO_TEMPLATE");
    const t = await prisma.campaignTemplate.findFirst({
      where: { id: b.templateId, isActive: true },
      select: { name: true, messages: { select: { stage: true, subject: true, body: true } } },
    });
    if (!t || !t.messages.length) throw ApiError(400, "That template has no content", "EMPTY_TEMPLATE");
    templateName = t.name;
    messages = t.messages;
  } else if (b.mode === "manual") {
    messages = (b.messages ?? []).map((m) => ({ stage: m.stage, subject: m.subject || null, body: m.body }));
    const fresh = messages.find((m) => m.stage === "FRESH");
    if (!fresh?.subject) throw ApiError(400, "The main mail needs a subject and a body", "NO_CONTENT");
  } else templateName = "ai generated";

  const hol = await holidaySet(tenantId);
  const why = nonWorkingWhy(b.date, hol);
  if (why) throw ApiError(400, `${b.date} is ${why} — campaigns go out Monday to Friday, not on public holidays`, "NOT_WORKING_DAY");

  const chk = await runChecks(req, b);
  const templateType = b.templateType ?? (b.mode === "personal" ? "personal" : "generic");
  const senders = await senderPool(tenantId, me, b.category, templateType);
  if (!senders.length)
    throw ApiError(400, `No sender email is allocated to you for Business Unit CSR / Service Line ${b.category} / ${templateType === "personal" ? "Personalised" : "Generic"} template. Nothing was assigned — ask an admin to allocate one (Sender pool).`, "NO_SENDERS");
  if (!chk.ok.length) {
    // nothing created: the reasons are the answer (200, campaign null — the page shows them)
    return { campaign: null, assigned: 0, message: "None of the selected SPOCs can go in this campaign", reasons: chk.reasons, blocks: chk.blocks, skipped: null, skipText: [] as string[] };
  }

  // rotation: start after the sender this person used last, among this pool
  const poolEmails = senders.map((s) => s.email);
  const last = await prisma.campaignRecipient.findFirst({
    where: { campaign: { createdById: me, channel: "EMAIL" }, senderEmail: { in: poolEmails, mode: "insensitive" } },
    orderBy: { createdAt: "desc" },
    select: { senderEmail: true },
  });
  let pool = senders;
  const li = last?.senderEmail ? poolEmails.indexOf(last.senderEmail.toLowerCase()) : -1;
  if (li >= 0 && pool.length > 1) pool = [...pool.slice(li + 1), ...pool.slice(0, li + 1)];

  // what each mailbox already carries that day, in total and per recipient company domain
  const used = await prisma.$queryRaw<{ se: string; rd: string; n: bigint }[]>`
    SELECT lower(trim(r."senderEmail")) se, lower(split_part(r.email, '@', 2)) rd, count(DISTINCT r."spocId") n
      FROM "CampaignRecipient" r JOIN "Campaign" c ON c.id = r."campaignId"
     WHERE c."tenantId" = ${tenantId} AND c.channel = 'EMAIL' AND c.status <> 'CANCELLED'
       AND c."campaignDate" = ${b.date}::date AND coalesce(trim(r."senderEmail"), '') <> ''
     GROUP BY 1, 2`;
  const senderUsed = new Map<string, number>(), domUsed = new Map<string, number>();
  for (const u of used) {
    senderUsed.set(u.se, (senderUsed.get(u.se) ?? 0) + Number(u.n));
    domUsed.set(`${u.se}|${u.rd}`, Number(u.n));
  }

  // same sender domain → same client on the day before / after (campaigns dated then, and mails sent the day before)
  const okSpocs = chk.ok.map((id) => chk.spocs.get(id)!);
  const clientIds = [...new Set(okSpocs.map((s) => s.clientId))];
  const prev = addDays(b.date, -1), nextD = addDays(b.date, 1);
  const near = await prisma.$queryRaw<{ cid: string; se: string | null }[]>`
    SELECT DISTINCT r."clientId" cid, lower(trim(r."senderEmail")) se
      FROM "CampaignRecipient" r JOIN "Campaign" c ON c.id = r."campaignId"
     WHERE c."tenantId" = ${tenantId} AND c.channel = 'EMAIL' AND c.status <> 'CANCELLED' AND r."clientId" = ANY(${clientIds})
       AND (c."campaignDate" IN (${prev}::date, ${nextD}::date)
            OR (r."sentAt" >= ${atIst(prev, "00:00")} AND r."sentAt" < ${atIst(b.date, "00:00")}))`;
  const consec = new Map<string, Set<string>>();
  for (const n of near) {
    if (!n.se) continue;
    const set = consec.get(n.cid) ?? new Set<string>();
    for (const k of keysOf(chk.boxDomain.get(n.se), n.se)) set.add(k);
    consec.set(n.cid, set);
  }
  const consecBlocked = (clientId: string, s: Sender) => {
    const set = consec.get(clientId);
    return !!set && keysOf(s.domain, s.email).some((k) => set.has(k));
  };

  // each SPOC's earlier senders: never the same mailbox as last time; prefer an unused domain, then an unused mailbox
  const prevBy = new Map<string, { emails: Map<string, number>; domains: Set<string>; last: string }>();
  for (const [sid, hs] of chk.hist) {
    const withSender = hs.filter((h) => h.sender).sort((a, c) => +new Date(a.at) - +new Date(c.at));
    if (!withSender.length) continue;
    const emails = new Map<string, number>();
    const domains = new Set<string>();
    for (const h of withSender) {
      emails.set(h.sender!, +new Date(h.at));
      for (const k of keysOf(chk.boxDomain.get(h.sender!), h.sender)) domains.add(k);
    }
    prevBy.set(sid, { emails, domains, last: withSender[withSender.length - 1]!.sender! });
  }
  // a resend batch: SPOCs with history first, so fresh ones follow the sender they landed on
  if (b.resend) okSpocs.sort((a, c) => Number(!prevBy.has(a.id)) - Number(!prevBy.has(c.id)));

  const sess = new Map<string, number>(), domSess = new Map<string, number>();
  const room = (s: Sender) => (senderUsed.get(s.email) ?? 0) + (sess.get(s.email) ?? 0) < SENDER_LIMIT;
  const domRoom = (s: Sender, rd: string) => (domUsed.get(`${s.email}|${rd}`) ?? 0) + (domSess.get(`${s.email}|${rd}`) ?? 0) < DOMAIN_CAP;
  const final: { spocId: string; clientId: string; email: string; sender: string }[] = [];
  const skipped = { sender: 0, domain: 0, consecutive: 0, sameSender: 0 };
  let cursor = 0;
  let runPref: Sender | null = null;
  for (const s of okSpocs) {
    const rd = domainOf(s.email);
    if (!rd) continue;
    const ph = prevBy.get(s.id);
    const skipDomCap = !!b.resend && !!ph;
    let chosen: Sender | null = null;
    let anyRoom = false, hitConsec = false, hitSame = false;
    if (b.resend && !ph && runPref) {
      if (room(runPref)) anyRoom = true;
      const c = consecBlocked(s.clientId, runPref);
      if (room(runPref) && c) hitConsec = true;
      if (room(runPref) && domRoom(runPref, rd) && !c) chosen = runPref;
    }
    const passes = ph ? ["domain", "email", "lru"] : ["any"];
    for (const pass of passes) {
      if (chosen) break;
      if (pass === "lru") {
        let best: Sender | null = null, bestAt = Infinity;
        for (const x of pool) {
          if (!room(x)) continue;
          anyRoom = true;
          if (consecBlocked(s.clientId, x)) { hitConsec = true; continue; }
          if (ph && x.email === ph.last) { hitSame = true; continue; }
          if (!skipDomCap && !domRoom(x, rd)) continue;
          const at = ph?.emails.get(x.email) ?? 0;
          if (at < bestAt) { bestAt = at; best = x; }
        }
        chosen = best;
      } else {
        const iter = pass === "any" && cursor > 0 ? [...pool.slice(cursor), ...pool.slice(0, cursor)] : pool;
        for (const x of iter) {
          if (!room(x)) continue;
          anyRoom = true;
          if (consecBlocked(s.clientId, x)) { hitConsec = true; continue; }
          if (pass === "domain" && keysOf(x.domain, x.email).some((k) => ph!.domains.has(k))) continue;
          if (pass === "email" && ph!.emails.has(x.email)) continue;
          if (!skipDomCap && !domRoom(x, rd)) continue;
          chosen = x;
          break;
        }
      }
    }
    if (!chosen) {
      if (hitConsec && anyRoom) skipped.consecutive++;
      else if (hitSame && ph) skipped.sameSender++;
      else if (anyRoom && !skipDomCap) skipped.domain++;
      else skipped.sender++;
      continue;
    }
    final.push({ spocId: s.id, clientId: s.clientId, email: s.email!, sender: chosen.email });
    runPref = chosen;
    if (!skipDomCap) domSess.set(`${chosen.email}|${rd}`, (domSess.get(`${chosen.email}|${rd}`) ?? 0) + 1);
    sess.set(chosen.email, (sess.get(chosen.email) ?? 0) + 1);
    cursor = (pool.indexOf(chosen) + 1) % pool.length;
  }
  const skipText = [
    skipped.sender && `${skipped.sender} — every sender already at ${SENDER_LIMIT} for ${b.date}`,
    skipped.domain && `${skipped.domain} — each sender with room already at ${DOMAIN_CAP} for that company that day`,
    skipped.consecutive && `${skipped.consecutive} — your sender domains mailed that client the day before / after`,
    skipped.sameSender && `${skipped.sameSender} — mailed before, and no sender other than last time's is left`,
  ].filter(Boolean) as string[];
  if (!final.length) {
    return { campaign: null, assigned: 0, message: `Nothing assigned: ${skipText.join("; ")}`, reasons: chk.reasons, blocks: chk.blocks, skipped, skipText };
  }

  // personalised: each SPOC's own six mails
  const personal = new Map<string, { stage: string; subject: string | null; body: string }[]>();
  if (b.mode === "personal") {
    for (const p of await prisma.personalTemplate.findMany({
      where: { spocId: { in: final.map((f) => f.spocId) }, category: b.category },
      select: { spocId: true, stages: true },
    }))
      personal.set(p.spocId, (p.stages as { stage: string; subject: string | null; body: string }[]) ?? []);
  }

  // BG17: a BU with its own chain (B2G) — only its listed creators start campaigns; checked before anything is written
  await assertBuCreator(tenantId, final.map((f) => f.spocId), me);
  const { name, time } = await nameAndTime(tenantId, b.category, b.date, b.time ?? null);
  const campaign = await prisma.$transaction(async (tx) => {
    const c = await tx.campaign.create({
      data: {
        tenantId,
        name,
        campaignNo: name,
        channel: "EMAIL",
        status: "SCHEDULED",
        createdById: me,
        campaignDate: new Date(b.date),
        campaignTime: time,
        scheduledAt: atIst(b.date, time),
        skipAlreadyCampaigned: false,
        ...(b.outreachTrack && { outreachTrack: b.outreachTrack }),
        ...(b.attachmentPath && { attachmentPath: b.attachmentPath }),
        templateId: b.mode === "template" ? (b.templateId ?? null) : null,
        audience: {
          source: opts.source ?? "Create & Assign",
          spocIds: final.map((f) => f.spocId),
          caspa: { date: b.date, time, category: b.category, templateName, templateType, resend: !!b.resend },
        } as Prisma.InputJsonValue,
        ...(messages.length && { messages: { create: messages.map((m) => ({ stage: m.stage, subject: m.subject, body: m.body })) } }),
      },
      select: { id: true, name: true },
    });
    await tx.campaignRecipient.createMany({
      data: final.map((f) => {
        const own = personal.get(f.spocId) ?? [];
        const first = own.find((x) => x.stage === "FRESH");
        const rest = Object.fromEntries(own.filter((x) => x.stage !== "FRESH" && STAGES.includes(x.stage as CampaignStage)).map((x) => [x.stage, { subject: x.subject, body: x.body }]));
        return {
          campaignId: c.id,
          spocId: f.spocId,
          clientId: f.clientId,
          stage: "FRESH" as const,
          email: f.email,
          senderEmail: f.sender,
          status: "PENDING" as const,
          subject: first?.subject ?? null,
          body: first?.body ?? null,
          ...(Object.keys(rest).length && { stageContent: rest as Prisma.InputJsonValue }),
        };
      }),
    });
    return c;
  });
  // straight into the 4-level approval (E10); n8n sends only what every level approved
  await createApproval(tenantId, campaign.id, final.map((f) => f.spocId), b.category, b.category, me, !!opts.oneLevel);

  const perSender: Record<string, number> = {};
  for (const f of final) perSender[f.sender] = (perSender[f.sender] ?? 0) + 1;
  return {
    campaign: { id: campaign.id, name: campaign.name, date: b.date, time },
    assigned: final.length,
    message: undefined as string | undefined,
    perSender,
    reasons: chk.reasons,
    blocks: chk.blocks,
    skipped,
    skipText,
  };
}

// ── 4. meta: templates for this line, holidays, my sender pool with that day's room, and the auto time
export const assignMetaQuery = z.object({
  category: CATEGORY.default("CSR"),
  date: YMD.optional(),
  templateType: z.enum(["generic", "personal"]).optional(),
});
export const assignMeta = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof assignMetaQuery>;
  const tenantId = req.user.tenantId;
  const hol = await holidaySet(tenantId);
  let date = q.date ?? istToday();
  if (!q.date) while (!working(date, hol)) date = addDays(date, 1);
  const [templates, senders, used] = await Promise.all([
    prisma.campaignTemplate.findMany({
      where: {
        channel: "EMAIL",
        isActive: true,
        AND: [
          { OR: [{ serviceLine: null }, { serviceLine: "" }, { serviceLine: { equals: q.category, mode: "insensitive" } }] },
          { OR: [{ businessUnit: null }, { businessUnit: "" }, { businessUnit: "B2B" }] }, // BU = B2B (CASPA: CSR / Enterprise)
        ],
      },
      select: { id: true, name: true, serviceLine: true, category: true, designationGroup: true, _count: { select: { messages: true } } },
      orderBy: [{ priority: "desc" }, { name: "asc" }],
    }),
    senderPool(tenantId, req.user.id, q.category, q.templateType ?? null),
    prisma.$queryRaw<{ se: string; n: bigint }[]>`
      SELECT lower(trim(r."senderEmail")) se, count(DISTINCT r."spocId") n
        FROM "CampaignRecipient" r JOIN "Campaign" c ON c.id = r."campaignId"
       WHERE c."tenantId" = ${tenantId} AND c.channel = 'EMAIL' AND c.status <> 'CANCELLED' AND c."campaignDate" = ${date}::date
       GROUP BY 1`,
  ]);
  const u = new Map(used.map((x) => [x.se, Number(x.n)]));
  const today = istToday();
  res.json({
    success: true,
    data: {
      today,
      date,
      autoTime: (await nameAndTime(tenantId, q.category, date, null)).time,
      limits: { perSender: SENDER_LIMIT, perCompany: DOMAIN_CAP, repeatGapDays: REPEAT_GAP_DAYS },
      templates: templates.map((t) => ({ id: t.id, name: t.name, serviceLine: t.serviceLine, category: t.category, designationGroup: t.designationGroup, stages: t._count.messages })),
      holidays: [...hol.entries()].filter(([d]) => d >= today).map(([d, n]) => ({ date: d, name: n || null })),
      senders: senders.map((s) => ({ email: s.email, domain: s.domain, used: u.get(s.email) ?? 0, room: Math.max(0, SENDER_LIMIT - (u.get(s.email) ?? 0)) })),
    },
  });
};

/** a stored template's mails, for the preview */
export const assignTemplate = async (req: Request, res: Response) => {
  const t = await prisma.campaignTemplate.findFirst({
    where: { id: String(req.params.id) },
    select: { id: true, name: true, messages: { select: { stage: true, subject: true, body: true } } },
  });
  if (!t) throw ApiError(404, "Template not found", "NOT_FOUND");
  t.messages.sort((a, c) => STAGES.indexOf(a.stage) - STAGES.indexOf(c.stage));
  res.json({ success: true, data: t });
};

// ── 5. holidays
export const listHolidays = async (req: Request, res: Response) => {
  const rows = await prisma.holiday.findMany({ orderBy: { date: "asc" }, select: { id: true, date: true, name: true } });
  res.json({ success: true, data: rows.map((r) => ({ id: r.id, date: r.date.toISOString().slice(0, 10), name: r.name })) });
};
export const holidayBody = z.object({ date: YMD, name: z.string().trim().max(120).optional() });
export const addHoliday = async (req: Request, res: Response) => {
  if (!isAdmin(req)) throw ApiError(403, "Only an admin can change holidays", "FORBIDDEN");
  const b = req.validatedBody as z.infer<typeof holidayBody>;
  const tenantId = req.user.tenantId;
  const r = await prisma.holiday.upsert({
    where: { tenantId_date: { tenantId, date: new Date(b.date) } },
    create: { tenantId, date: new Date(b.date), name: b.name || null },
    update: { name: b.name || null },
  });
  res.status(201).json({ success: true, data: { id: r.id, date: b.date, name: r.name } });
};
export const deleteHoliday = async (req: Request, res: Response) => {
  if (!isAdmin(req)) throw ApiError(403, "Only an admin can change holidays", "FORBIDDEN");
  await prisma.holiday.deleteMany({ where: { id: String(req.params.id) } });
  res.json({ success: true });
};

// ── 6. E5 sender mailboxes (CASPA tbl_domain_data): who sends from which mailbox, for which BU + line.
// Admins allocate them; the person creating a campaign only ever sees their own pool (meta.senders).
// No password is stored in sift — the sending credentials live with n8n.
export const mailboxBody = z.object({
  email: z.string().trim().toLowerCase().email().max(200),
  domain: z.string().trim().toLowerCase().max(200).optional(),
  ownerId: z.string().uuid().nullable().optional(),
  businessUnit: z.enum(["B2B", "B2G", "B2I"]).nullable().optional(), // BU = customer type; CSR / KaaS / TaaS are service lines
  serviceLine: CATEGORY.nullable().optional(),
  templateType: z.enum(["generic", "personal", "both"]).nullable().optional(),
  isActive: z.boolean().optional(),
});
export const mailboxPatch = mailboxBody.omit({ email: true }).partial();

export const listMailboxes = async (req: Request, res: Response) => {
  if (!isAdmin(req)) throw ApiError(403, "Only an admin can see every sender mailbox", "FORBIDDEN");
  const rows = await prisma.senderMailbox.findMany({
    orderBy: [{ isActive: "desc" }, { email: "asc" }],
    select: {
      id: true, email: true, domain: true, ownerId: true, businessUnit: true, serviceLine: true, templateType: true,
      health: true, isActive: true, legacyCaspaId: true, createdAt: true,
    },
  });
  const owners = await prisma.user.findMany({
    where: { id: { in: [...new Set(rows.map((r) => r.ownerId).filter(Boolean))] as string[] } },
    select: { id: true, firstName: true, lastName: true },
  });
  const nm = new Map(owners.map((u) => [u.id, [u.firstName, u.lastName].filter(Boolean).join(" ")]));
  res.json({ success: true, data: rows.map((r) => ({ ...r, owner: r.ownerId ? (nm.get(r.ownerId) ?? null) : null })) });
};

export const addMailbox = async (req: Request, res: Response) => {
  if (!isAdmin(req)) throw ApiError(403, "Only an admin can add a sender mailbox", "FORBIDDEN");
  const b = req.validatedBody as z.infer<typeof mailboxBody>;
  const r = await prisma.senderMailbox.create({
    data: {
      tenantId: req.user.tenantId,
      email: b.email,
      domain: b.domain || domainOf(b.email),
      ownerId: b.ownerId ?? null,
      businessUnit: b.businessUnit ?? "B2B",
      serviceLine: b.serviceLine ?? null,
      templateType: b.templateType ?? null,
      isActive: b.isActive ?? true,
      addedById: req.user.id,
    },
  });
  res.status(201).json({ success: true, data: { id: r.id } });
};

export const updateMailbox = async (req: Request, res: Response) => {
  if (!isAdmin(req)) throw ApiError(403, "Only an admin can change a sender mailbox", "FORBIDDEN");
  const b = req.validatedBody as z.infer<typeof mailboxPatch>;
  const data: Prisma.SenderMailboxUpdateManyMutationInput & { ownerId?: string | null } = {};
  if (b.domain !== undefined) data.domain = b.domain;
  if (b.ownerId !== undefined) data.ownerId = b.ownerId;
  if (b.businessUnit !== undefined) data.businessUnit = b.businessUnit;
  if (b.serviceLine !== undefined) data.serviceLine = b.serviceLine;
  if (b.templateType !== undefined) data.templateType = b.templateType;
  if (b.isActive !== undefined) data.isActive = b.isActive;
  const n = await prisma.senderMailbox.updateMany({ where: { id: String(req.params.id) }, data });
  if (!n.count) throw ApiError(404, "Sender mailbox not found", "NOT_FOUND");
  res.json({ success: true });
};

// ── S4.2: CASPA enrichment_management.php ?action=parse_campaign_attachment: a Word / PDF file with the
// whole campaign (main mail + FU1–5) → the six stages for "Type them here". Nothing is stored.
export const parseCampaignFile = async (req: Request, res: Response) => {
  if (!req.file) throw ApiError(400, "Choose a .docx or .pdf file", "NO_FILE");
  try {
    res.json({ success: true, data: await parseCampaignDoc(req.file.buffer, req.file.originalname) });
  } catch (e) {
    if (e instanceof DocError) throw ApiError(400, e.message, "BAD_DOC");
    throw e;
  }
};
