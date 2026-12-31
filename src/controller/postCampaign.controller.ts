// File: postCampaign.controller.ts
// Path: src/controller/postCampaign.controller.ts
//
// H1 — CASPA's 📈 Post Campaign (view_spoc_csr_dashboard.php ppLoad / ppRender, data from campaign_pre_post_dashboard.php
// ?ajax=data, plus ?api=pp_spocs and ?api=pp_wa): pre / post analysis of the e-mail campaigns in a date range.
//   GET /campaigns/post-analysis?from=YYYY-MM-DD&to=YYYY-MM-DD[&campaign=<id>][&businessUnitId=<id,id>]
//   pre       who was targeted: campaigns, recipients (campaign × SPOC), unique SPOCs / clients, by business unit,
//             state, CSR category, designation (top 12)
//   post      what happened, each recipient once per outcome over the main mail and all follow-ups: sent, delivered,
//             opened, clicked, replied, unsubscribed, bounced; meetings after the campaign; outcome mix (best result per
//             recipient); main mail vs FU1–FU5; daily sends and replies
//   segments  the same per business type / state / CSR category / designation (Pre vs post)
//   campaigns one row per campaign;   clients  one row per client;   spocs  one row per targeted SPOC (Clients & SPOCs)
//   wa        WhatsApp beside e-mail: the same clients' SPOCs, the same dates (sent / delivered / read / replied /
//             failed, per WhatsApp message)
// A campaign belongs to the range by its Campaign Date (else the day it was created), India time. Admins
// (outreach.read or super admin) see every campaign; others the campaigns they created.
//   bands     IT expenses / paid-up / authorised capital of the clients in CASPA's bands (ppBandOf), for those who may
//             read financials; a figure hidden from the role on the Clients table (Column access) is left out here too
// Not in sift (CASPA had it): bot clicks / "actual opens" (no bot flag on sift events).

import type { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { hiddenColumnsFor } from "@/controller/columnAccess.controller";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const postCampaignQuery = z.object({
  from: z.string().regex(DAY),
  to: z.string().regex(DAY),
  campaign: z.string().uuid().optional(),
  /** CASPA analyses one customer type at a time: only the recipients whose client is in these business units */
  businessUnitId: z.string().regex(/^[0-9a-f-]{36}(,[0-9a-f-]{36})*$/i).optional(),
});
const IST_MS = 330 * 60_000;
const istDay = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);
const RECIP_CAP = 60_000;

type Flags = { sent: boolean; del: boolean; open: boolean; click: boolean; rep: boolean; unsub: boolean; bounce: boolean };
type Tot = { target: number; sent: number; del: number; open: number; click: number; rep: number; unsub: number; bounce: number; meet: number };
const blank = (): Tot => ({ target: 0, sent: 0, del: 0, open: 0, click: 0, rep: 0, unsub: 0, bounce: 0, meet: 0 });
const addF = (t: Tot, f: Flags) => {
  t.target++;
  if (f.sent) t.sent++;
  if (f.del) t.del++;
  if (f.open) t.open++;
  if (f.click) t.click++;
  if (f.rep) t.rep++;
  if (f.unsub) t.unsub++;
  if (f.bounce) t.bounce++;
};
const top = (m: Map<string, number>, n = 12) => {
  const all = [...m].sort((a, b) => b[1] - a[1]);
  const head = all.slice(0, n).map(([label, value]) => ({ label, value }));
  const rest = all.slice(n).reduce((a, [, v]) => a + v, 0);
  return rest ? [...head, { label: "Others", value: rest }] : head;
};
const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
/** the client's business unit: B2B / B2I / B2G (customer type — never a service line) */
const typeOf = (c: { businessUnit: { code: string | null; name: string } | null }) =>
  c.businessUnit?.code ?? c.businessUnit?.name ?? "No BU";
const label = (c: { name: string; campaignNo: string | null }) =>
  c.campaignNo && c.campaignNo !== c.name ? `${c.campaignNo} · ${c.name}` : c.name;
const nm = (u: { firstName: string; lastName: string | null } | null | undefined) =>
  u ? [u.firstName, u.lastName].filter(Boolean).join(" ") : "";

/** the figures CASPA bands, and the Clients column each one is (what Column access hides) */
const FIN = [
  { key: "itBand", label: "IT Expenses", column: "itExpenses" },
  { key: "paidBand", label: "Paid-up Capital", column: "paidUpCapital" },
  { key: "authBand", label: "Authorised Capital", column: "authorisedCapital" },
] as const;
type FinKey = (typeof FIN)[number]["key"];
const NO_FIGURE = "Not available";
const BANDS = ["Below ₹1 Cr", "₹1 – 10 Cr", "₹10 – 100 Cr", "₹100 – 1,000 Cr", "₹1,000 Cr and above", NO_FIGURE];
/** CASPA ppAmt: "₹440 Cr", "45 L", "1,20,000" → rupees */
const rupees = (raw: string | null | undefined) => {
  const t = (raw ?? "").toLowerCase();
  const mult = /\bcr\b|crore/.test(t) ? 1e7 : /\bl\b|lakh|lac/.test(t) ? 1e5 : /\bk\b/.test(t) ? 1e3 : 1;
  const m = t.replace(/[₹,]|rs\.?|inr/g, "").match(/-?\d+(\.\d+)?/);
  return m ? parseFloat(m[0]) * mult : 0;
};
/** CASPA ppBandOf */
const bandOf = (n: number) => (!n ? NO_FIGURE : BANDS[n < 1e7 ? 0 : n < 1e8 ? 1 : n < 1e9 ? 2 : n < 1e10 ? 3 : 4]!);

export const postCampaign = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof postCampaignQuery>;
  const tenantId = req.user.tenantId;
  const admin = !!(req.user.isSuperAdmin || req.permissions?.["outreach.read"]);
  const from = new Date(`${q.from}T00:00:00+05:30`);
  const to = new Date(new Date(`${q.to}T00:00:00+05:30`).getTime() + 86_400_000);
  const fromD = new Date(`${q.from}T00:00:00Z`); // campaignDate is a plain date
  const toD = new Date(`${q.to}T00:00:00Z`);

  const buIds = q.businessUnitId?.split(",");
  const inBu: Prisma.CampaignRecipientWhereInput = buIds ? { spoc: { client: { businessUnitId: { in: buIds } } } } : {};
  const campWhere: Prisma.CampaignWhereInput = {
    tenantId,
    channel: "EMAIL",
    ...(!admin && { createdById: req.user.id }),
    ...(buIds && { recipients: { some: inBu } }),
    OR: [{ campaignDate: { gte: fromD, lte: toD } }, { campaignDate: null, createdAt: { gte: from, lt: to } }],
  };
  const inRange = await prisma.campaign.findMany({
    where: campWhere,
    orderBy: [{ campaignDate: "desc" }, { createdAt: "desc" }],
    select: {
      id: true, name: true, campaignNo: true, campaignDate: true, createdAt: true, status: true,
      createdBy: { select: { firstName: true, lastName: true } },
      approval: { select: { category: true } },
    },
  });
  const pick = q.campaign ? inRange.filter((c) => c.id === q.campaign) : inRange;
  const campList = inRange.map((c) => ({
    id: c.id, name: label(c),
    date: c.campaignDate ? c.campaignDate.toISOString().slice(0, 10) : istDay(c.createdAt),
  }));
  if (!pick.length) {
    res.json({ success: true, data: { empty: true, campaignList: campList } });
    return;
  }

  const recs = await prisma.campaignRecipient.findMany({
    where: { campaignId: { in: pick.map((c) => c.id) }, ...inBu },
    take: RECIP_CAP,
    select: {
      campaignId: true, spocId: true, clientId: true, stage: true, status: true,
      sentAt: true, deliveredAt: true, openedAt: true, repliedAt: true,
      events: { select: { type: true, at: true } },
      spoc: {
        select: {
          firstName: true, lastName: true, designation: true, email: true, phone: true, state: true, city: true,
          callStatus: true,
          client: {
            select: {
              id: true, name: true, businessUnit: { select: { code: true, name: true } },
              csr: { select: { caspaCsrCategory: true, latestSpentRs: true, latestFy: true, itExpenses: true } },
            },
          },
        },
      },
    },
  });

  const flagsOf = (r: (typeof recs)[number]): Flags => {
    const ev = new Set(r.events.map((e) => e.type));
    const st = r.status;
    const rep = !!r.repliedAt || ev.has("REPLIED") || st === "REPLIED";
    const click = ev.has("CLICKED") || st === "CLICKED" || rep;
    const open = !!r.openedAt || ev.has("OPENED") || st === "OPENED" || click;
    const bounce = ev.has("BOUNCED") || ev.has("FAILED") || st === "BOUNCED" || st === "FAILED";
    const del = !bounce && (!!r.deliveredAt || ev.has("DELIVERED") || st === "DELIVERED" || open);
    const sent = !!r.sentAt || ev.has("SENT") || del || bounce || !["PENDING", "QUEUED"].includes(st);
    const unsub = ev.has("UNSUBSCRIBED") || st === "UNSUBSCRIBED";
    return { sent, del, open, click, rep, unsub, bounce };
  };

  // meetings after the campaign: a meeting task with the client from its first mail in the range onwards
  const firstMail = new Map<string, Date>();
  for (const r of recs) {
    const at = r.sentAt ?? r.events[0]?.at;
    if (!at) continue;
    const f = firstMail.get(r.clientId);
    if (!f || at < f) firstMail.set(r.clientId, at);
  }
  const meetRows = firstMail.size
    ? await prisma.workTask.findMany({
        where: { kind: "MEETING", clientId: { in: [...firstMail.keys()] }, OR: [{ dueAt: { gte: from } }, { dueAt: null, createdAt: { gte: from } }] },
        select: { clientId: true, spocId: true, dueAt: true, createdAt: true, meeting: { select: { proposalStatus: true, meetingStatus: true } } },
      })
    : [];
  const meetByClient = new Map<string, { n: number; prop: number }>();
  const meetBySpoc = new Map<string, number>();
  for (const m of meetRows) {
    const at = m.dueAt ?? m.createdAt;
    if (at < (firstMail.get(m.clientId) ?? at) || m.meeting?.meetingStatus === "Cancelled") continue;
    const x = meetByClient.get(m.clientId) ?? { n: 0, prop: 0 };
    x.n++;
    if (m.meeting?.proposalStatus) x.prop++;
    meetByClient.set(m.clientId, x);
    if (m.spocId) meetBySpoc.set(m.spocId, (meetBySpoc.get(m.spocId) ?? 0) + 1);
  }

  // the clients' financial bands
  const hidden = req.permissions?.["client_financials.read"] || req.user.isSuperAdmin ? await hiddenColumnsFor("clients", req.user) : null;
  const fin = hidden ? FIN.filter((f) => !hidden.has(f.column)) : [];
  const capital = new Map<string, { paid: number; auth: number }>(); // the latest year that has the figure
  if (fin.some((f) => f.key !== "itBand"))
    for (const x of await prisma.clientCorporateFinancial.findMany({
      where: { clientId: { in: [...new Set(recs.map((r) => r.spoc.client.id))] } }, // as the rows below: the SPOC's client today
      orderBy: { fy: "desc" },
      select: { clientId: true, paidUpCapitalRs: true, authorisedCapitalRs: true },
    })) {
      const c = capital.get(x.clientId) ?? { paid: 0, auth: 0 };
      c.paid ||= Number(x.paidUpCapitalRs ?? 0);
      c.auth ||= Number(x.authorisedCapitalRs ?? 0);
      capital.set(x.clientId, c);
    }
  const bandsOf = (cl: { id: string; csr: { itExpenses: string | null } | null }) => {
    const all: Record<FinKey, () => number> = {
      itBand: () => rupees(cl.csr?.itExpenses),
      paidBand: () => capital.get(cl.id)?.paid ?? 0,
      authBand: () => capital.get(cl.id)?.auth ?? 0,
    };
    return Object.fromEntries(fin.map((f) => [f.key, bandOf(all[f.key]())])) as Partial<Record<FinKey, string>>;
  };
  const segFin = new Map(fin.map((f) => [f.key, new Map<string, Tot>()]));

  // one pass over the recipients
  const T = blank();
  const STAGES = ["FRESH", "FU1", "FU2", "FU3", "FU4", "FU5"] as const;
  const stages = STAGES.map(() => ({ sent: 0, del: 0, open: 0, click: 0 }));
  const mix = [0, 0, 0, 0, 0, 0]; // replied, clicked, opened only, delivered not opened, sent not delivered, not sent
  const daily = new Map<string, { sent: number; replies: number }>();
  const perCamp = new Map<string, Tot>();
  const seg = { type: new Map<string, Tot>(), state: new Map<string, Tot>(), category: new Map<string, Tot>(), designation: new Map<string, Tot>() };
  const byType = new Map<string, number>(), byState = new Map<string, number>(), byCat = new Map<string, number>(), byDes = new Map<string, number>();
  const seenSpoc = new Set<string>();
  type C = {
    id: string; name: string; type: string; state: string; category: string; csrSpent: string; spocs: Set<string>;
    camps: Set<string>; sent: number; del: number; open: number; click: number; rep: number; meet: number; last: Date | null; firstSpoc: string;
    bands: Partial<Record<FinKey, string>>;
  };
  const clients = new Map<string, C>();
  type S = {
    id: string; clientId: string; client: string; type: string; category: string; csrSpent: string; state: string; name: string;
    designation: string; email: string; mobile: string; location: string; callStatus: string; mails: number; camps: Set<string>;
    last: Date | null; campNames: Set<string>;
  };
  const spocs = new Map<string, S>();
  const campName = new Map(pick.map((c) => [c.id, label(c)]));
  const fmtRs = (d: Prisma.Decimal | null | undefined) => {
    const n = d ? Number(d) : 0;
    return !n ? "" : n >= 1e7 ? `₹${(n / 1e7).toFixed(2)} Cr` : n >= 1e5 ? `₹${(n / 1e5).toFixed(2)} L` : `₹${n.toLocaleString("en-IN")}`;
  };

  for (const r of recs) {
    const f = flagsOf(r);
    const s = r.spoc;
    const cl = s.client;
    const type = typeOf(cl);
    const state = (s.state ?? "").trim() || "Not given";
    const cat = (cl.csr?.caspaCsrCategory ?? "").trim() || "N/A";
    const des = (s.designation ?? "").trim() || "Not given";
    addF(T, f);
    const pc = perCamp.get(r.campaignId) ?? blank();
    addF(pc, f);
    perCamp.set(r.campaignId, pc);
    for (const [k, v] of [["type", type], ["state", state], ["category", cat], ["designation", des]] as const) {
      const t = seg[k].get(v) ?? blank();
      addF(t, f);
      seg[k].set(v, t);
    }
    const si = STAGES.indexOf(r.stage as (typeof STAGES)[number]);
    if (si >= 0) {
      if (f.sent) stages[si]!.sent++;
      if (f.del) stages[si]!.del++;
      if (f.open) stages[si]!.open++;
      if (f.click) stages[si]!.click++;
    }
    mix[f.rep ? 0 : f.click ? 1 : f.open ? 2 : f.del ? 3 : f.sent ? 4 : 5]!++;
    const sentAt = r.sentAt ?? (f.sent ? r.events.find((e) => e.type === "SENT")?.at ?? null : null);
    if (sentAt) {
      const d = daily.get(istDay(sentAt)) ?? { sent: 0, replies: 0 };
      d.sent++;
      daily.set(istDay(sentAt), d);
    }
    const repAt = r.repliedAt ?? r.events.find((e) => e.type === "REPLIED")?.at;
    if (repAt) {
      const d = daily.get(istDay(repAt)) ?? { sent: 0, replies: 0 };
      d.replies++;
      daily.set(istDay(repAt), d);
    }
    if (!seenSpoc.has(r.spocId)) {
      seenSpoc.add(r.spocId);
      bump(byDes, des);
    }
    let c = clients.get(cl.id);
    if (!c) {
      c = {
        id: cl.id, name: cl.name, type, state, category: cat, csrSpent: fmtRs(cl.csr?.latestSpentRs), spocs: new Set(),
        camps: new Set(), sent: 0, del: 0, open: 0, click: 0, rep: 0, meet: meetByClient.get(cl.id)?.n ?? 0, last: null, firstSpoc: r.spocId,
        bands: bandsOf(cl),
      };
      clients.set(cl.id, c);
      bump(byType, type);
      bump(byState, state);
      bump(byCat, cat);
    }
    for (const [k, m] of segFin) {
      const t = m.get(c.bands[k]!) ?? blank();
      addF(t, f);
      m.set(c.bands[k]!, t);
    }
    c.spocs.add(r.spocId);
    c.camps.add(r.campaignId);
    if (f.sent) c.sent++;
    if (f.del) c.del++;
    if (f.open) c.open++;
    if (f.click) c.click++;
    if (f.rep) c.rep++;
    if (sentAt && (!c.last || sentAt > c.last)) c.last = sentAt;
    let sp = spocs.get(r.spocId);
    if (!sp) {
      sp = {
        id: r.spocId, clientId: cl.id, client: cl.name, type, category: cat, csrSpent: c.csrSpent, state: s.state ?? "",
        name: nm(s), designation: s.designation ?? "", email: s.email ?? "", mobile: s.phone ?? "", location: s.city ?? "",
        callStatus: s.callStatus ?? "", mails: 0, camps: new Set(), last: null, campNames: new Set(),
      };
      spocs.set(r.spocId, sp);
    }
    if (f.sent) sp.mails++;
    sp.camps.add(r.campaignId);
    sp.campNames.add(campName.get(r.campaignId) ?? "");
    if (sentAt && (!sp.last || sentAt > sp.last)) sp.last = sentAt;
  }
  for (const [cid, m] of meetByClient) if (clients.has(cid)) T.meet += m.n;
  // meetings per segment / campaign: by the client's type, state and category; designation and campaign by the SPOC
  for (const c of clients.values()) {
    const n = c.meet;
    if (!n) continue;
    for (const [k, v] of [["type", c.type], ["state", c.state], ["category", c.category]] as const) seg[k].get(v)!.meet += n;
    for (const [k, m] of segFin) m.get(c.bands[k]!)!.meet += n;
  }
  for (const [sid, n] of meetBySpoc) {
    const sp = spocs.get(sid);
    if (!sp) continue;
    const t = seg.designation.get(sp.designation.trim() || "Not given");
    if (t) t.meet += n;
    for (const cid of sp.camps) perCamp.get(cid)!.meet += n;
  }

  // 💬 WhatsApp beside e-mail: the same clients' SPOCs, the same dates
  const waRecs = clients.size
    ? await prisma.campaignRecipient.findMany({
        where: {
          clientId: { in: [...clients.keys()] },
          campaign: { tenantId, channel: "WHATSAPP" },
          OR: [{ sentAt: { gte: from, lt: to } }, { status: "FAILED", createdAt: { gte: from, lt: to } }],
        },
        take: RECIP_CAP,
        select: {
          spocId: true, clientId: true, status: true, sentAt: true, createdAt: true, deliveredAt: true, openedAt: true, repliedAt: true,
          campaign: { select: { name: true, waProgramme: { select: { name: true } } } },
        },
      })
    : [];
  const waSpoc = new Map<string, { sent: number; del: number; read: number; rep: number; fail: number; last: Date | null; progs: Set<string> }>();
  const waProg = new Map<string, { name: string; spocs: Set<string>; sent: number; fail: number; rep: number; first: Date | null; last: Date | null }>();
  for (const w of waRecs) {
    const failed = w.status === "FAILED";
    const at = w.sentAt ?? w.createdAt;
    const pn = w.campaign.waProgramme?.name || w.campaign.name;
    const x = waSpoc.get(w.spocId) ?? { sent: 0, del: 0, read: 0, rep: 0, fail: 0, last: null, progs: new Set<string>() };
    if (failed) x.fail++;
    else {
      x.sent++;
      if (w.deliveredAt || w.openedAt || w.repliedAt) x.del++;
      if (w.openedAt || w.repliedAt) x.read++;
      if (w.repliedAt) x.rep++;
    }
    if (!x.last || at > x.last) x.last = at;
    x.progs.add(pn);
    waSpoc.set(w.spocId, x);
    const g = waProg.get(pn) ?? { name: pn, spocs: new Set<string>(), sent: 0, fail: 0, rep: 0, first: null, last: null };
    g.spocs.add(w.spocId);
    if (failed) g.fail++;
    else g.sent++;
    if (w.repliedAt) g.rep++;
    if (!g.first || at < g.first) g.first = at;
    if (!g.last || at > g.last) g.last = at;
    waProg.set(pn, g);
  }
  // the WhatsApp of a client = of all its SPOCs (also ones not in the e-mail campaigns)
  const waClient = new Map<string, { spocs: Set<string>; sent: number; rep: number }>();
  for (const w of waRecs) {
    const x = waClient.get(w.clientId) ?? { spocs: new Set<string>(), sent: 0, rep: 0 };
    if (w.status !== "FAILED") {
      x.spocs.add(w.spocId);
      x.sent++;
      if (w.repliedAt) x.rep++;
    }
    waClient.set(w.clientId, x);
  }

  const segOut = (m: Map<string, Tot>, n = 30) =>
    [...m].sort((a, b) => b[1].target - a[1].target).slice(0, n).map(([label, t]) => ({ label, ...t }));
  const waTot = { messaged: 0, sent: 0, del: 0, read: 0, rep: 0, fail: 0, replied: 0 };
  for (const [sid, w] of waSpoc) {
    if (!spocs.has(sid)) continue;
    if (w.sent) waTot.messaged++;
    if (w.rep) waTot.replied++;
    waTot.sent += w.sent;
    waTot.del += w.del;
    waTot.read += w.read;
    waTot.rep += w.rep;
    waTot.fail += w.fail;
  }

  res.json({
    success: true,
    data: {
      empty: false,
      campaignList: campList,
      truncated: recs.length >= RECIP_CAP,
      pre: {
        campaigns: pick.length, recipients: T.target, spocs: seenSpoc.size, clients: clients.size,
        byType: top(byType), byState: top(byState), byCategory: top(byCat), byDesignation: top(byDes),
        // null: this person may not see the figures
        financial: fin.length
          ? {
              known: [...clients.values()].filter((c) => Object.values(c.bands).some((b) => b !== NO_FIGURE)).length,
              measures: fin.map((f) => ({ key: f.key, label: f.label })),
              bands: BANDS.map((label) => ({
                label,
                ...Object.fromEntries(fin.map((f) => [f.key, [...clients.values()].filter((c) => c.bands[f.key] === label).length])),
              })),
            }
          : null,
      },
      post: {
        totals: T,
        proposals: [...meetByClient].filter(([cid]) => clients.has(cid)).reduce((a, [, m]) => a + m.prop, 0),
        mix,
        stages: STAGES.map((s, i) => ({ stage: s === "FRESH" ? "Main" : s, ...stages[i]! })),
        daily: [...daily].sort((a, b) => a[0].localeCompare(b[0])).map(([date, d]) => ({ date, ...d })),
      },
      segments: { type: segOut(seg.type), state: segOut(seg.state), category: segOut(seg.category), designation: segOut(seg.designation),
        ...Object.fromEntries([...segFin].map(([k, m]) => [k, BANDS.filter((b) => m.has(b)).map((label) => ({ label, ...m.get(label)! }))])),
      },
      campaigns: pick.map((c) => ({
        id: c.id, name: campName.get(c.id)!, date: c.campaignDate ? c.campaignDate.toISOString().slice(0, 10) : istDay(c.createdAt),
        category: c.approval?.category ?? "", status: c.status, createdBy: nm(c.createdBy), ...(perCamp.get(c.id) ?? blank()),
      })),
      clients: [...clients.values()]
        .sort((a, b) => b.rep - a.rep || b.click - a.click || b.open - a.open || b.sent - a.sent)
        .map((c) => {
          const w = waClient.get(c.id);
          return {
            id: c.id, name: c.name, type: c.type, state: c.state, category: c.category, csrSpent: c.csrSpent, ...c.bands,
            spocsTargeted: c.spocs.size, campaigns: c.camps.size, sent: c.sent, del: c.del, open: c.open, click: c.click, rep: c.rep, meet: c.meet,
            last: c.last ? istDay(c.last) : null, firstSpoc: c.firstSpoc,
            waSpocs: w?.spocs.size ?? 0, waSent: w?.sent ?? 0, waRep: w?.rep ?? 0,
          };
        }),
      spocs: [...spocs.values()].map((s) => {
        const w = waSpoc.get(s.id);
        return {
          id: s.id, clientId: s.clientId, client: s.client, type: s.type, category: s.category, csrSpent: s.csrSpent, state: s.state,
          name: s.name, designation: s.designation, email: s.email, mobile: s.mobile, location: s.location, callStatus: s.callStatus,
          mails: s.mails, campaigns: s.camps.size, last: s.last ? istDay(s.last) : null, campaignNames: [...s.campNames].filter(Boolean).join(", "),
          waSent: w?.sent ?? 0, waDel: w?.del ?? 0, waRead: w?.read ?? 0, waRep: w?.rep ?? 0, waFail: w?.fail ?? 0,
          waLast: w?.last ? w.last.toISOString() : null, waProgs: w ? [...w.progs].join(", ") : "",
        };
      }),
      wa: {
        totals: waTot,
        programmes: [...waProg.values()]
          .sort((a, b) => b.sent - a.sent)
          .map((g) => ({ name: g.name, spocs: g.spocs.size, sent: g.sent, fail: g.fail, rep: g.rep, first: g.first, last: g.last })),
      },
    },
  });
};
