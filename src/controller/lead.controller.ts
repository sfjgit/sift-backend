// File: lead.controller.ts
// Path: src/controller/lead.controller.ts
//
// Lead qualification — CASPA's MQL / SQL / Call Priority marks, as a proper funnel.
// A SPOC moves NONE → MQL (marketing qualified) → SQL (sales qualified). Call Priority is a
// separate "ring them today" flag, set by a person or by n8n after a reply on a campaign.
//
//   PATCH /spocs/:id/lead          { stage: 'NONE'|'MQL'|'SQL', callPriority?: boolean }
//   POST  /spocs/lead/bulk         { spocIds, stage?, callPriority? }

import { Request, Response } from "express";
import { z } from "zod";
import { LeadStage, Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { ApiError, notFound } from "@/utils/httpError";
import { spocScopeWhere } from "@/services/scope.service";
import { logClientActivity } from "@/services/clientActivity.service";

/** how each stage reads on the timeline — "marked Pre-MQL", not "marked PRE_MQL" */
export const LEAD_LABEL: Record<LeadStage, string> = {
  NONE: "None",
  PRE_MQL: "Pre-MQL",
  MQL: "MQL",
  SQL: "SQL",
};

export const leadBody = z.object({
  stage: z.nativeEnum(LeadStage).optional(),
  callPriority: z.boolean().optional(),
});
export const leadBulkBody = leadBody.extend({
  spocIds: z.array(z.string().uuid()).min(1).max(500),
});

/** apply the mark to one SPOC inside a transaction, and log it on the client timeline */
async function applyLead(
  tx: Prisma.TransactionClient,
  req: Request,
  spoc: { id: string; clientId: string; firstName: string; lastName: string | null; leadStage: LeadStage },
  stage: LeadStage | undefined,
  callPriority: boolean | undefined,
) {
  const data: Prisma.ClientSpocUpdateInput = {};
  if (stage !== undefined && stage !== spoc.leadStage) {
    data.leadStage = stage;
    data.leadStageAt = new Date();
    data.leadStageBy = { connect: { id: req.user.id } };
  }
  if (callPriority !== undefined) {
    data.callPriority = callPriority;
    data.callPriorityAt = callPriority ? new Date() : null;
  }
  if (!Object.keys(data).length) return false;
  data.workedAt = new Date();

  await tx.clientSpoc.update({ where: { id: spoc.id }, data });
  const name = [spoc.firstName, spoc.lastName].filter(Boolean).join(" ");
  const bits: string[] = [];
  if (data.leadStage) bits.push(stage === "NONE" ? "lead mark cleared" : `marked ${LEAD_LABEL[stage!]}`);
  if (callPriority !== undefined) bits.push(callPriority ? "flagged to call" : "call flag cleared");
  await logClientActivity(tx, {
    clientId: spoc.clientId,
    spocId: spoc.id,
    actorId: req.user.id,
    type: "SALES_STATUS_CHANGED",
    summary: `${name}: ${bits.join(", ")}`,
  });
  return true;
}

// ── PATCH /spocs/:id/lead
export const setLead = async (req: Request, res: Response) => {
  const { id } = req.validatedParams as { id: string };
  const b = req.validatedBody as z.infer<typeof leadBody>;
  const spoc = await prisma.clientSpoc.findFirst({
    where: { id, ...(await spocScopeWhere(req.user, req.scope!)) },
    select: { id: true, clientId: true, firstName: true, lastName: true, leadStage: true },
  });
  if (!spoc) throw notFound("SPOC");
  await prisma.$transaction((tx) => applyLead(tx, req, spoc, b.stage, b.callPriority));
  res.json({ success: true });
};

// ── POST /spocs/lead/bulk
export const setLeadBulk = async (req: Request, res: Response) => {
  const b = req.validatedBody as z.infer<typeof leadBulkBody>;
  if (b.stage === undefined && b.callPriority === undefined)
    throw ApiError(400, "Say what to set — a stage or the call flag", "NOTHING_TO_SET");
  const spocs = await prisma.clientSpoc.findMany({
    where: { id: { in: b.spocIds }, ...(await spocScopeWhere(req.user, req.scope!)) },
    select: { id: true, clientId: true, firstName: true, lastName: true, leadStage: true },
  });
  let changed = 0;
  for (const spoc of spocs)
    await prisma.$transaction(async (tx) => {
      if (await applyLead(tx, req, spoc, b.stage, b.callPriority)) changed += 1;
    });
  res.json({ success: true, data: { changed } });
};

// ── GET /spocs/:id/messages — every campaign message sent to this SPOC, with its events
// (CASPA's "WhatsApp Msgs" / message history). Email and WhatsApp both, newest first.
export const spocMessages = async (req: Request, res: Response) => {
  const { id } = req.validatedParams as { id: string };
  const spoc = await prisma.clientSpoc.findFirst({
    where: { id, ...(await spocScopeWhere(req.user, req.scope!)) },
    select: { id: true },
  });
  if (!spoc) throw notFound("SPOC");

  const rows = await prisma.campaignRecipient.findMany({
    where: { spocId: id },
    select: {
      id: true,
      status: true,
      email: true,
      phone: true,
      createdAt: true,
      sentAt: true,
      deliveredAt: true,
      openedAt: true,
      repliedAt: true,
      lastEventAt: true,
      stage: true,
      senderEmail: true,
      subject: true,
      body: true,
      campaign: {
        select: {
          id: true, name: true, channel: true, campaignNo: true, createdBy: { select: { id: true, firstName: true, lastName: true } },
          // WhatsApp: which approved message it was, so the contact pop-up shows it as it arrived (CASPA wa_history)
          waProgramme: { select: { id: true, name: true, serviceLine: true, recordType: true, imageUrl: true } },
          waTemplate: { select: { headerType: true, footerText: true, buttons: true } },
        },
      },
      events: { select: { type: true, at: true, raw: true }, orderBy: { at: "asc" }, take: 30 },
    },
    orderBy: [{ sentAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
    take: 300,
  });
  // a WhatsApp send keeps its text on the campaign (one per stage), not on each recipient
  const waIds = [...new Set(rows.filter((r) => r.campaign.channel === "WHATSAPP" && !r.body).map((r) => r.campaign.id))];
  const waText = new Map(
    (waIds.length ? await prisma.campaignMessage.findMany({ where: { campaignId: { in: waIds } }, select: { campaignId: true, stage: true, body: true } }) : []).map((m) => [
      `${m.campaignId}:${m.stage}`,
      m.body,
    ]),
  );
  // replies carry their text in raw (CASPA email_replies / WhatsApp REPLY); other raw stays server-side
  const data = rows.map(({ campaign: { waProgramme, waTemplate, ...campaign }, ...r }) => ({
    ...r,
    body: r.body ?? (campaign.channel === "WHATSAPP" ? (waText.get(`${campaign.id}:${r.stage}`) ?? null) : null),
    campaign: {
      ...campaign,
      createdBy: campaign.createdBy ? { id: campaign.createdBy.id, name: `${campaign.createdBy.firstName} ${campaign.createdBy.lastName ?? ""}`.trim() } : null,
      wa: waProgramme
        ? { ...waProgramme, headerType: waTemplate?.headerType ?? null, footer: waTemplate?.footerText ?? null, buttons: waTemplate?.buttons ?? null }
        : null,
    },
    events: r.events.map((e) => {
      const raw = (e.raw ?? {}) as { text?: string; subject?: string; reason?: string };
      return { type: e.type, at: e.at, ...(e.type === "REPLIED" && { text: raw.text ?? null, subject: raw.subject ?? null }), ...((e.type === "BOUNCED" || e.type === "FAILED") && { reason: raw.reason ?? null }) };
    }),
  }));
  res.json({ success: true, data });
};

/** GET /clients/:id/campaigns — CASPA client_campaigns + client_wa: every campaign that reached a SPOC of this client */
export const clientCampaigns = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const spocs = await prisma.clientSpoc.findMany({
    where: { clientId: id, ...(await spocScopeWhere(req.user, req.scope!)) },
    select: { id: true },
  });
  if (!spocs.length) { res.json({ success: true, data: { campaigns: [], spocs: [] } }); return; }
  const rows = await prisma.campaignRecipient.findMany({
    where: { spocId: { in: spocs.map((s) => s.id) }, sentAt: { not: null } },
    select: {
      id: true, stage: true, status: true, sentAt: true, senderEmail: true, deliveredAt: true, openedAt: true, repliedAt: true,
      spoc: { select: { id: true, firstName: true, lastName: true, designation: true } },
      campaign: { select: { id: true, name: true, channel: true, campaignNo: true, status: true } },
    },
  });
  type Agg = { id: string; name: string; channel: string; campaignNo: string | null; status: string; spocs: Set<string>; messages: number; delivered: number; opened: number; replied: number; failed: number; senders: Set<string>; first: Date | null; last: Date | null };
  const camps = new Map<string, Agg>();
  const perSpoc = new Map<string, { id: string; name: string; designation: string | null; email: number; wa: number; delivered: number; opened: number; replied: number; last: Date | null }>();
  const DELIV = new Set(["DELIVERED", "OPENED", "CLICKED", "REPLIED", "UNSUBSCRIBED"]);
  for (const r of rows) {
    const c = camps.get(r.campaign.id) ?? { ...r.campaign, spocs: new Set<string>(), messages: 0, delivered: 0, opened: 0, replied: 0, failed: 0, senders: new Set<string>(), first: null, last: null };
    c.spocs.add(r.spoc.id); c.messages++;
    if (DELIV.has(r.status)) c.delivered++;
    if (["OPENED", "CLICKED", "REPLIED"].includes(r.status)) c.opened++;
    if (r.status === "REPLIED") c.replied++;
    if (r.status === "FAILED" || r.status === "BOUNCED") c.failed++;
    if (r.senderEmail) c.senders.add(r.senderEmail);
    if (!c.first || r.sentAt! < c.first) c.first = r.sentAt;
    if (!c.last || r.sentAt! > c.last) c.last = r.sentAt;
    camps.set(r.campaign.id, c);
    const p = perSpoc.get(r.spoc.id) ?? { id: r.spoc.id, name: `${r.spoc.firstName} ${r.spoc.lastName ?? ""}`.trim(), designation: r.spoc.designation, email: 0, wa: 0, delivered: 0, opened: 0, replied: 0, last: null };
    if (r.campaign.channel === "EMAIL") p.email++; else p.wa++;
    if (DELIV.has(r.status)) p.delivered++;
    if (["OPENED", "CLICKED", "REPLIED"].includes(r.status)) p.opened++;
    if (r.status === "REPLIED") p.replied++;
    if (!p.last || r.sentAt! > p.last) p.last = r.sentAt;
    perSpoc.set(r.spoc.id, p);
  }
  res.json({
    success: true,
    data: {
      campaigns: [...camps.values()].map((c) => ({ ...c, spocs: c.spocs.size, senders: [...c.senders] })).sort((a, b) => +(b.last ?? 0) - +(a.last ?? 0)),
      spocs: [...perSpoc.values()].sort((a, b) => +(b.last ?? 0) - +(a.last ?? 0)),
    },
  });
};
