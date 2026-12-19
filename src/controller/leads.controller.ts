// File: leads.controller.ts
// Path: src/controller/leads.controller.ts
//
// CASPA's 🎯 Pre MQL / 🤝 MQL / 🏆 SQL board (combined_spoc_dashboard.php b2ispoc_sqlLeads), DERIVED:
//   a lead      = a SPOC who replied to a campaign (email or WhatsApp), or was added as a Pre MQL by hand
//                 (here: leadStage set to PRE_MQL / MQL / SQL by a person)
//   MQL         = the lead has a meeting booked            ("[12 Dec 2026] MQL = meeting booked")
//   proposal    = a meeting carries a proposal status
//   SQL (deal)  = a proposal closed (not lost), or the MOU was signed
// Owner of a lead = the SPOC's owner (CASPA spoc_by → handlerId). Super admin sees every lead.

import { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { spocScopeWhere } from "@/services/scope.service";

const USER = { select: { id: true, firstName: true, lastName: true } } as const;
const who = (u: { id: string; firstName: string; lastName: string } | null) => (u ? { id: u.id, name: `${u.firstName} ${u.lastName}`.trim() } : null);
export const CLOSED = /(deal\s*(completed|closed)|closed\s*won|won)/i;
export const LOST = /lost/i;

export const leadsQuery = z.object({
  /** last-contact date range (YYYY-MM-DD) — CASPA filters on the lead's latest reply */
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  userId: z.string().optional(),
});

export const getLeads = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof leadsQuery>;
  const scope = await spocScopeWhere(req.user, req.scope!);
  const owner: Prisma.ClientSpocWhereInput = req.user.isSuperAdmin
    ? q.userId && q.userId !== "all" ? { handlerId: q.userId } : {}
    : q.userId === "all" ? {} : { handlerId: q.userId ?? req.user.id };

  const spocs = await prisma.clientSpoc.findMany({
    where: {
      ...scope,
      ...owner,
      OR: [{ campaignRecipients: { some: { repliedAt: { not: null } } } }, { leadStage: { not: "NONE" } }],
    },
    select: {
      id: true, firstName: true, lastName: true, designation: true, email: true, phone: true,
      leadStage: true, leadStageAt: true, leadStageBy: USER,
      callStatus: true, callStatusAt: true, lastCallAt: true,
      handler: USER,
      client: { select: { id: true, name: true, assignments: { where: { endedAt: null }, select: { user: USER } } } },
      campaignRecipients: {
        where: { repliedAt: { not: null } },
        select: {
          repliedAt: true,
          campaign: { select: { id: true, name: true, channel: true } },
          events: { where: { type: "REPLIED" }, orderBy: { at: "desc" }, take: 1, select: { at: true, raw: true } },
        },
      },
      tasks: {
        where: { kind: "MEETING" },
        select: { id: true, dueAt: true, meeting: { select: { meetingStatus: true, proposalStatus: true, mouShared: true, revenueAmountRs: true } } },
      },
    },
    take: 5000,
  });

  const rows = spocs.map((s) => {
    const email = s.campaignRecipients.filter((r) => r.campaign.channel === "EMAIL");
    const wa = s.campaignRecipients.filter((r) => r.campaign.channel === "WHATSAPP");
    const replies = [...s.campaignRecipients].sort((a, b) => +b.repliedAt! - +a.repliedAt!);
    const last = replies[0];
    const raw = (last?.events[0]?.raw ?? {}) as { subject?: string; text?: string };
    const meetings = s.tasks.length;
    const proposals = s.tasks.filter((t) => (t.meeting?.proposalStatus ?? "").trim() !== "").length;
    const deals = s.tasks.filter((t) => (CLOSED.test(t.meeting?.proposalStatus ?? "") && !LOST.test(t.meeting?.proposalStatus ?? "")) || t.meeting?.mouShared === true).length;
    const revenueRs = s.tasks.reduce((n, t) => n + Number(t.meeting?.revenueAmountRs ?? 0), 0);
    const derived = deals ? "SQL" : meetings ? "MQL" : "PRE_MQL";
    const rank = { NONE: 0, PRE_MQL: 1, MQL: 2, SQL: 3 } as const;
    const stage = rank[s.leadStage] > rank[derived] ? s.leadStage : derived;
    const firstReply = replies.length ? replies[replies.length - 1]!.repliedAt : null;
    const lastContact = last?.repliedAt ?? s.leadStageAt ?? null;
    return {
      spocId: s.id,
      name: `${s.firstName} ${s.lastName ?? ""}`.trim(),
      designation: s.designation, email: s.email, phone: s.phone,
      client: { id: s.client.id, name: s.client.name },
      owner: who(s.handler),
      assignedSales: s.client.assignments.map((a) => who(a.user)!),
      stage,
      manual: s.leadStage !== "NONE" ? { stage: s.leadStage, at: s.leadStageAt, by: who(s.leadStageBy) } : null,
      emailReplies: email.length,
      waReplies: wa.length,
      firstReply,
      lastContact,
      lastReply: last ? { at: last.repliedAt, channel: last.campaign.channel, campaign: { id: last.campaign.id, name: last.campaign.name }, subject: raw.subject ?? null, text: raw.text ? String(raw.text).slice(0, 300) : null } : null,
      callStatus: s.callStatus, callStatusAt: s.callStatusAt, lastCallAt: s.lastCallAt,
      meetings, proposals, deals, revenueRs,
    };
  });

  const inRange = (d: Date | null) => {
    if (!q.from && !q.to) return true;
    if (!d) return false;
    const day = new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
    return (!q.from || day >= q.from) && (!q.to || day <= q.to);
  };
  const list = rows.filter((r) => inRange(r.lastContact)).sort((a, b) => +(b.lastContact ?? 0) - +(a.lastContact ?? 0));

  res.json({
    success: true,
    data: {
      rows: list,
      counts: {
        leads: list.length,
        preMql: list.filter((r) => r.stage === "PRE_MQL").length,
        mql: list.filter((r) => r.stage === "MQL").length,
        sql: list.filter((r) => r.stage === "SQL").length,
        emailReplies: list.filter((r) => r.emailReplies > 0).length,
        waReplies: list.filter((r) => r.waReplies > 0).length,
        manual: list.filter((r) => r.manual).length,
        called: list.filter((r) => r.callStatus).length,
        notCalled: list.filter((r) => !r.callStatus).length,
        meetings: list.filter((r) => r.meetings > 0).length,
        proposals: list.filter((r) => r.proposals > 0).length,
        noOwner: list.filter((r) => !r.owner).length,
        revenueRs: list.reduce((n, r) => n + r.revenueRs, 0),
      },
    },
  });
};
