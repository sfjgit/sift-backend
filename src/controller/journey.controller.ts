// File: journey.controller.ts
//
// CASPA's "🧭 Client & SPOC history" (campaign_client_journey.php + cj_extra) and the lead
// journey (sql_journey): ONE timeline per client or per SPOC, newest first, of everything that
// happened — campaign mails (with what the provider reported), email replies, WhatsApp sends and
// replies, calls, tasks, comments, meetings, proposals, deals, and the ownership / sales-status
// changes. The client view covers every SPOC of the client the asker may see.

import type { Request, Response } from "express";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { notFound } from "@/utils/httpError";
import { EMPTY_LIST_QUERY, spocListWhere, toSpocResponse } from "@/controller/spoc.controller";
import { CALL_STATUS_LABELS } from "@/controller/callPriority.controller";
import { CLOSED, LOST } from "@/controller/leads.controller";

export const KINDS = [
  "mail", "mail_reply", "wa", "wa_reply", "call", "task", "comment", "mql", "meeting", "proposal", "deal", "change",
] as const;
type Kind = (typeof KINDS)[number];

export interface JourneyItem {
  id: string;
  at: Date;
  kind: Kind;
  spoc: { id: string; name: string } | null;
  by: string | null;
  title: string;
  detail: string | null;
  status: string | null;
  /** what the row can open */
  ref?: { campaignId?: string; taskId?: string; channel?: "EMAIL" | "WHATSAPP"; mqlId?: string; mqlFile?: "sift" | "caspa" | null };
  /** a mail or a WhatsApp: what the history counts by (a queued one is not a sent one) */
  msg?: { campaign: string; sent: boolean; delivered: boolean; opened: boolean; clicked: boolean; status: string };
}

/** a meeting as the history's Meetings tab lists it */
export interface JourneyMeeting {
  id: string;
  at: Date;
  spoc: { id: string; name: string } | null;
  mode: string | null;
  status: string | null;
  proposal: string | null;
  amountRs: number | null;
  addedBy: string | null;
  takenBy: string | null;
  remarks: string | null;
}
const DELIVERED = new Set(["DELIVERED", "OPENED", "CLICKED", "REPLIED", "UNSUBSCRIBED"]);
const OPENED = new Set(["OPENED", "CLICKED", "REPLIED"]);

const USER = { select: { firstName: true, lastName: true } } as const;
const nm = (u?: { firstName: string; lastName: string | null } | null) =>
  u ? [u.firstName, u.lastName].filter(Boolean).join(" ") : null;
const cut = (s: unknown, n = 400) => (s == null || s === "" ? null : String(s).replace(/\s+/g, " ").trim().slice(0, n));
const isDeal = (m: { proposalStatus: string | null; mouShared: boolean | null }) =>
  (CLOSED.test(m.proposalStatus ?? "") && !LOST.test(m.proposalStatus ?? "")) || m.mouShared === true;

// activity worth a salesperson's eye; the rest (pipeline runs, field edits) is noise here, and
// NOTE_ / TASK_ rows are already in the timeline as the note / task itself
const CHANGE_TYPES = [
  "SPOC_ADDED", "SPOC_REASSIGNED", "CLIENT_ASSIGNED", "SALES_STATUS_CHANGED", "SPOC_APPROVED", "SPOC_REJECTED",
  "INTERACTION_LOGGED",
] as const;

const PER_KIND = 3000;

async function buildTimeline(clientId: string, spocIds: string[], withClientLevel: boolean) {
  const spocOrClient = withClientLevel
    ? { clientId, OR: [{ spocId: { in: spocIds } }, { spocId: null }] }
    : { spocId: { in: spocIds } };
  const [recips, calls, tasks, notes, acts, names, mqls] = await Promise.all([
    prisma.campaignRecipient.findMany({
      where: { spocId: { in: spocIds } },
      select: {
        id: true, spocId: true, stage: true, status: true, sentAt: true, createdAt: true, deliveredAt: true, openedAt: true,
        repliedAt: true, subject: true, body: true,
        campaign: { select: { id: true, name: true, channel: true, createdBy: USER, waProgramme: { select: { name: true } } } },
        events: { where: { type: { in: ["REPLIED", "BOUNCED", "FAILED", "CLICKED"] } }, select: { id: true, type: true, at: true, raw: true } },
      },
      orderBy: { createdAt: "desc" },
      take: PER_KIND,
    }),
    prisma.spocCallEvent.findMany({
      where: { spocId: { in: spocIds } },
      select: { id: true, spocId: true, status: true, prevStatus: true, remarks: true, followUpAt: true, occurredAt: true, source: true, calledBy: USER },
      orderBy: { occurredAt: "desc" },
      take: PER_KIND,
    }),
    prisma.workTask.findMany({
      where: spocOrClient,
      select: {
        id: true, spocId: true, kind: true, title: true, notes: true, dueAt: true, status: true, createdAt: true, closedAt: true, closeNote: true,
        assignee: USER, createdBy: USER,
        meeting: {
          select: {
            mode: true, meetingStatus: true, minutes: true, notes: true, proposalStatus: true, proposalDate: true, proposalAmountRs: true,
            revenueAmountRs: true, mouShared: true, creditSignedDate: true, mouStartDate: true, salesUser: USER,
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: PER_KIND,
    }),
    prisma.clientNote.findMany({
      where: spocOrClient,
      select: { id: true, spocId: true, content: true, createdAt: true, author: USER },
      orderBy: { createdAt: "desc" },
      take: PER_KIND,
    }),
    prisma.clientActivity.findMany({
      where: { ...spocOrClient, type: { in: [...CHANGE_TYPES] } },
      select: { id: true, spocId: true, type: true, summary: true, meta: true, createdAt: true, actor: USER },
      orderBy: { createdAt: "desc" },
      take: PER_KIND,
    }),
    prisma.clientSpoc.findMany({ where: { id: { in: spocIds } }, select: { id: true, firstName: true, lastName: true } }),
    // CASPA b2g "Add MQL" records (mql_journey shows them first)
    prisma.mqlLead.findMany({
      where: { spocId: { in: spocIds } },
      select: { id: true, spocId: true, receivedOn: true, fileName: true, fileKey: true, legacyFileUrl: true, createdAt: true, assignedTo: USER, createdBy: USER },
      orderBy: { receivedOn: "desc" },
      take: PER_KIND,
    }),
  ]);
  const spocName = new Map(names.map((s) => [s.id, nm(s)!]));
  const sp = (id: string | null) => (id ? { id, name: spocName.get(id) ?? "SPOC" } : null);
  const items: JourneyItem[] = [];
  const meetings: JourneyMeeting[] = [];

  for (const r of recips) {
    const wa = r.campaign.channel === "WHATSAPP";
    const camp = wa ? (r.campaign.waProgramme?.name ?? r.campaign.name) : r.campaign.name;
    const failed = r.events.find((e) => e.type === "BOUNCED" || e.type === "FAILED");
    items.push({
      id: `r:${r.id}`,
      at: r.sentAt ?? r.createdAt,
      kind: wa ? "wa" : "mail",
      spoc: sp(r.spocId),
      by: nm(r.campaign.createdBy),
      title: wa ? `WhatsApp · ${camp}` : `Campaign mail · ${camp}${r.stage !== "FRESH" ? ` · ${r.stage}` : ""}`,
      detail: wa ? cut(r.body, 220) : (cut(r.subject, 220) ?? null),
      status: r.status === "PENDING" ? "QUEUED" : failed ? `${r.status} · ${cut((failed.raw as { reason?: string } | null)?.reason, 80) ?? ""}`.replace(/ · $/, "") : r.status,
      ref: { campaignId: r.campaign.id, channel: wa ? "WHATSAPP" : "EMAIL" },
      msg: {
        campaign: r.campaign.name,
        sent: !!r.sentAt,
        delivered: DELIVERED.has(r.status) || !!r.deliveredAt,
        opened: OPENED.has(r.status) || !!r.openedAt,
        clicked: r.status === "CLICKED" || r.events.some((e) => e.type === "CLICKED"),
        status: r.status,
      },
    });
    for (const e of r.events.filter((x) => x.type === "REPLIED")) {
      const raw = (e.raw ?? {}) as { text?: string; subject?: string };
      items.push({
        id: `e:${e.id}`,
        at: e.at,
        kind: wa ? "wa_reply" : "mail_reply",
        spoc: sp(r.spocId),
        by: null,
        title: wa ? `WhatsApp reply · ${camp}` : `Email reply · ${raw.subject ?? camp}`,
        detail: cut(raw.text, 600),
        status: null,
        ref: { campaignId: r.campaign.id, channel: wa ? "WHATSAPP" : "EMAIL" },
      });
    }
  }
  for (const c of calls)
    items.push({
      id: `c:${c.id}`,
      at: c.occurredAt,
      kind: "call",
      spoc: sp(c.spocId),
      by: nm(c.calledBy),
      title: `Call · ${CALL_STATUS_LABELS[c.status] ?? c.status}`,
      detail: [cut(c.remarks, 400), c.followUpAt ? `Follow up ${c.followUpAt.toISOString().slice(0, 10)}` : null].filter(Boolean).join(" · ") || null,
      status: c.source === "IMPORT" ? "from CASPA" : null,
    });
  for (const t of tasks) {
    if (t.kind !== "MEETING" || !t.meeting) {
      items.push({
        id: `t:${t.id}`,
        at: t.dueAt ?? t.createdAt,
        kind: "task",
        spoc: sp(t.spocId),
        by: nm(t.assignee),
        title: `${t.kind === "CALL" ? "Call back" : "Task"} · ${t.title}`,
        detail: cut(t.closeNote ?? t.notes, 300),
        status: t.status,
        ref: { taskId: t.id },
      });
      continue;
    }
    const m = t.meeting;
    meetings.push({
      id: t.id, at: t.dueAt ?? t.createdAt, spoc: sp(t.spocId), mode: m.mode, status: m.meetingStatus, proposal: m.proposalStatus,
      amountRs: m.proposalAmountRs == null ? null : Number(m.proposalAmountRs), addedBy: nm(t.createdBy), takenBy: nm(m.salesUser) ?? nm(t.assignee),
      remarks: cut(m.minutes.filter(Boolean).join(" · ") || m.notes, 500),
    });
    items.push({
      id: `m:${t.id}`,
      at: t.dueAt ?? t.createdAt,
      kind: "meeting",
      spoc: sp(t.spocId),
      by: nm(m.salesUser) ?? nm(t.assignee),
      title: `Meeting · ${t.title}${m.mode ? ` (${m.mode})` : ""}`,
      detail: cut(m.minutes.filter(Boolean).join(" · ") || m.notes, 500),
      status: m.meetingStatus,
      ref: { taskId: t.id },
    });
    if ((m.proposalStatus ?? "").trim())
      items.push({
        id: `p:${t.id}`,
        at: m.proposalDate ?? t.dueAt ?? t.createdAt,
        kind: "proposal",
        spoc: sp(t.spocId),
        by: nm(m.salesUser) ?? nm(t.assignee),
        title: `Proposal · ${m.proposalStatus}`,
        detail: m.proposalAmountRs != null ? `₹${Number(m.proposalAmountRs).toLocaleString("en-IN")}` : null,
        status: m.proposalStatus,
        ref: { taskId: t.id },
      });
    if (isDeal(m))
      items.push({
        id: `d:${t.id}`,
        at: m.creditSignedDate ?? m.mouStartDate ?? m.proposalDate ?? t.dueAt ?? t.createdAt,
        kind: "deal",
        spoc: sp(t.spocId),
        by: nm(m.salesUser) ?? nm(t.assignee),
        title: `Deal · ${m.mouShared ? "MoU shared" : m.proposalStatus}`,
        detail: m.revenueAmountRs != null ? `Revenue ₹${Number(m.revenueAmountRs).toLocaleString("en-IN")}` : null,
        status: "WON",
        ref: { taskId: t.id },
      });
  }
  for (const q of mqls)
    items.push({
      id: `q:${q.id}`,
      at: q.receivedOn,
      kind: "mql",
      spoc: sp(q.spocId),
      by: nm(q.createdBy),
      title: `MQL received${q.assignedTo ? ` · assigned to ${nm(q.assignedTo)}` : ""}`,
      detail: q.fileName,
      status: "MQL",
      ref: { mqlId: q.id, mqlFile: q.fileKey ? "sift" : q.legacyFileUrl ? "caspa" : null },
    });
  for (const n of notes)
    items.push({ id: `n:${n.id}`, at: n.createdAt, kind: "comment", spoc: sp(n.spocId), by: nm(n.author), title: "Comment", detail: cut(n.content, 800), status: null });
  for (const a of acts) {
    const meta = (a.meta ?? {}) as Record<string, unknown>;
    // calls, sends and reply answers are already in the timeline as themselves
    if (a.type === "INTERACTION_LOGGED" && (meta.callEventId || meta.campaignId || meta.eventId || meta.mqlId)) continue;
    items.push({
      id: `a:${a.id}`,
      at: a.createdAt,
      kind: "change",
      spoc: sp(a.spocId),
      by: nm(a.actor),
      title: a.type === "INTERACTION_LOGGED" ? "Logged" : a.type.replace(/_/g, " ").toLowerCase().replace(/^./, (x) => x.toUpperCase()),
      detail: cut(a.summary, 400),
      status: null,
    });
  }
  items.sort((x, y) => +y.at - +x.at);
  const totals = Object.fromEntries(KINDS.map((k) => [k, items.filter((i) => i.kind === k).length])) as Record<Kind, number>;
  meetings.sort((x, y) => +y.at - +x.at);
  return { items, totals, meetings };
}

export const journeyQuery = z.object({
  spocId: z.string().uuid().optional(),
});

/** GET /clients/:id/history — CASPA cjOverlay: every SPOC of the client, one timeline */
export const clientHistory = async (req: Request, res: Response) => {
  const clientId = String(req.params.id);
  const q = req.validatedQuery as z.infer<typeof journeyQuery>;
  const c = await prisma.client.findFirst({
    where: { id: clientId, tenantId: req.user.tenantId },
    select: {
      id: true, name: true,
      company: { select: { industry: { select: { label: true } }, category: { select: { label: true } } } },
      csr: { select: { caspaCsrCategory: true, latestFy: true, latestSpentRs: true, itExpenses: true, authorisedCategory: true } },
      corporateFinancials: {
        where: { OR: [{ paidUpCapitalRs: { not: null } }, { authorisedCapitalRs: { not: null } }] },
        orderBy: { fy: "desc" }, take: 1, select: { paidUpCapitalRs: true, authorisedCapitalRs: true },
      },
      locations: { where: { isActive: true }, orderBy: { isPrimary: "desc" }, take: 1, select: { city: true, district: true, state: true } },
      assignments: { where: { endedAt: null }, orderBy: { assignedAt: "asc" }, select: { role: true, user: USER } },
    },
  });
  if (!c) throw notFound("Client");
  const spocs = await prisma.clientSpoc.findMany({
    where: { AND: [await spocListWhere(req, EMPTY_LIST_QUERY), { clientId }] },
    select: {
      id: true, firstName: true, lastName: true, designation: true, leadStage: true, callStatus: true, email: true, phone: true,
      linkedinUrl: true, state: true, businessUnit: { select: { name: true } }, serviceLine: { select: { name: true } }, handler: USER,
    },
    orderBy: { firstName: "asc" },
  });
  const ids = q.spocId ? spocs.filter((s) => s.id === q.spocId).map((s) => s.id) : spocs.map((s) => s.id);
  const { items, totals, meetings } = await buildTimeline(clientId, ids, !q.spocId);
  const per = new Map<string, number>();
  for (const i of items) if (i.spoc) per.set(i.spoc.id, (per.get(i.spoc.id) ?? 0) + 1);
  const perms = req.permissions ?? {};
  const people = (role: "SALES" | "DEVELOPER") => [...new Set(c.assignments.filter((a) => a.role === role).map((a) => nm(a.user)!))];
  const at = c.locations[0];
  const cap = c.corporateFinancials[0];
  const rs = (v: { toString(): string } | null | undefined) => (v == null ? null : Number(v));
  res.json({
    success: true,
    data: {
      client: {
        id: c.id, name: c.name,
        category: c.company?.category?.label ?? null, industry: c.company?.industry?.label ?? null, csrCategory: c.csr?.caspaCsrCategory ?? null,
        place: [at?.city ?? at?.district, at?.state].filter(Boolean).join(", ") || null,
        sales: people("SALES"), assignedTo: people("DEVELOPER"),
        /** left out for people who may not see client figures */
        ...(perms["client_financials.read"] && {
          money: {
            csrSpentRs: rs(c.csr?.latestSpentRs), csrFy: c.csr?.latestFy ?? null,
            itExpenses: c.csr?.itExpenses ?? null, authorisedCategory: c.csr?.authorisedCategory ?? null,
            paidUpRs: rs(cap?.paidUpCapitalRs), authorisedRs: rs(cap?.authorisedCapitalRs),
          },
        }),
      },
      spocs: spocs.map((raw) => {
        const s = toSpocResponse(raw, perms);
        return {
          id: s.id, name: nm(s), designation: s.designation, leadStage: s.leadStage, callStatus: s.callStatus, events: per.get(s.id) ?? 0,
          email: s.email, phone: s.phone, linkedin: s.linkedinUrl, state: s.state, bu: s.businessUnit.name, sl: s.serviceLine.name, owner: nm(s.handler),
        };
      }),
      totals,
      items,
      meetings,
    },
  });
};

/** GET /spocs/:id/journey — CASPA sql_journey: one lead, reply → meeting → proposal → deal */
export const spocJourney = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const s = await prisma.clientSpoc.findFirst({
    where: { AND: [await spocListWhere(req, EMPTY_LIST_QUERY), { id }] },
    select: {
      id: true, firstName: true, lastName: true, designation: true, email: true, phone: true, leadStage: true, leadStageAt: true,
      callStatus: true, handler: USER, client: { select: { id: true, name: true } },
    },
  });
  if (!s) throw notFound("SPOC");
  const { items, totals } = await buildTimeline(s.client.id, [s.id], false);
  const first = (k: Kind, pred: (i: JourneyItem) => boolean = () => true) =>
    items.filter((i) => i.kind === k && pred(i)).reduce<Date | null>((m, i) => (!m || i.at < m ? i.at : m), null);
  const firstReply = [first("mail_reply"), first("wa_reply")].filter(Boolean).sort((a, b) => +a! - +b!)[0] ?? null;
  const firstMeeting = first("meeting");
  const firstHeld = first("meeting", (i) => /complete|held|done/i.test(i.status ?? ""));
  const firstProposal = first("proposal");
  const firstDeal = first("deal");
  const firstMql = first("mql");
  const derived = firstDeal ? "SQL" : firstMeeting || firstMql ? "MQL" : firstReply ? "PRE_MQL" : "NONE";
  const rank = { NONE: 0, PRE_MQL: 1, MQL: 2, SQL: 3 } as const;
  res.json({
    success: true,
    data: {
      spoc: {
        id: s.id, name: nm(s), designation: s.designation, email: s.email, phone: s.phone, client: s.client,
        owner: nm(s.handler), callStatus: s.callStatus,
      },
      stage: rank[s.leadStage] > rank[derived] ? s.leadStage : derived,
      manualStage: s.leadStage !== "NONE" ? { stage: s.leadStage, at: s.leadStageAt } : null,
      milestones: {
        firstMail: first("mail"), firstWhatsapp: first("wa"), firstReply, firstCall: first("call"), firstMql,
        firstMeeting, firstHeldMeeting: firstHeld, firstProposal, firstDeal,
      },
      totals,
      items,
    },
  });
};
