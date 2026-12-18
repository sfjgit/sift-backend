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
      sentAt: true,
      deliveredAt: true,
      openedAt: true,
      repliedAt: true,
      lastEventAt: true,
      stage: true,
      senderEmail: true,
      campaign: { select: { id: true, name: true, channel: true, campaignNo: true } },
      events: { select: { type: true, at: true }, orderBy: { at: "desc" }, take: 20 },
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  res.json({ success: true, data: rows });
};
