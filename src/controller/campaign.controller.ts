// File: campaign.controller.ts
// Path: src/controller/campaign.controller.ts
//
// Campaigns — a batch of one message to many SPOCs on one channel (CASPA's Fresh / FU1–FU5).
// We OWN the campaign and are the source of truth. n8n (Chetan) runs the send; the email /
// WhatsApp PROVIDER reports back by webhook. See docs/N8N_CAMPAIGN_API.md.
//
// This file is the people-facing side (JWT, auto-scoped to the tenant):
//   GET  /campaigns                list
//   POST /campaigns                create (DRAFT or SCHEDULED)
//   GET  /campaigns/:id            one, with its recipient roll-up
//   PATCH /campaigns/:id           edit / schedule / pause / cancel
//   GET  /campaigns/:id/audience-count   how many SPOCs it would go to right now
//
// n8n and the provider talk to /svc/campaigns/* instead (service key) — see svcCampaign.controller.

import { Request, Response } from "express";
import { z } from "zod";
import { CampaignChannel, CampaignStage, CampaignStatus, Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { notFound } from "@/utils/httpError";
import { pageMeta, toSkipTake } from "@/utils/pagination";

const PERSON = { id: true, firstName: true, lastName: true } as const;

/**
 * The SPOCs a campaign sends to, from its saved filter. A focused subset of the SPOC list
 * filters — the ones that make sense for a send — plus two rules that always hold:
 *   • only APPROVED, active SPOCs (you do not campaign to unapproved contacts), and
 *   • they must have the contact the channel needs (an email to email, a phone to WhatsApp).
 */
export function audienceWhere(
  audience: Record<string, unknown>,
  channel: CampaignChannel,
): Prisma.ClientSpocWhereInput {
  const a = audience ?? {};
  const str = (k: string) => (typeof a[k] === "string" && a[k] ? (a[k] as string) : undefined);
  const arr = (k: string) =>
    Array.isArray(a[k]) && (a[k] as unknown[]).length ? (a[k] as string[]) : undefined;
  const contact: Prisma.ClientSpocWhereInput =
    channel === "WHATSAPP"
      ? { AND: [{ phone: { not: null } }, { phone: { not: "" } }] }
      : { AND: [{ email: { not: null } }, { email: { not: "" } }] };

  const w: Prisma.ClientSpocWhereInput = {
    isActive: true,
    approvalStatus: "APPROVED",
    client: { deletedAt: null },
    ...contact,
  };
  const bu = arr("businessUnitId");
  if (bu) w.businessUnitId = { in: bu };
  const sl = arr("serviceLineId");
  if (sl) w.serviceLineId = { in: sl };
  const ss = arr("salesStatusId");
  if (ss) w.salesStatusId = { in: ss };
  const ls = str("leadStage");
  if (ls) w.leadStage = ls as "MQL";
  if (a.callPriority === true) w.callPriority = true;
  const st = str("state");
  if (st) w.state = { equals: st, mode: "insensitive" };
  const pj = arr("projectId");
  if (pj) w.projectIds = { hasSome: pj };
  const cl = str("clientId");
  if (cl) w.clientId = cl;
  const hd = arr("handlerId");
  if (hd) w.handlerId = { in: hd };
  return w;
}

const CHANNEL = z.nativeEnum(CampaignChannel);
export const campaignBody = z.object({
  name: z.string().trim().min(1).max(200),
  channel: CHANNEL.default("EMAIL"),
  stage: z.nativeEnum(CampaignStage).default("FRESH"),
  audience: z.record(z.string(), z.any()),
  subject: z.string().trim().max(300).nullable().optional(),
  body: z.string().trim().min(1).max(20_000),
  scheduledAt: z.coerce.date().nullable().optional(),
  status: z.enum(["DRAFT", "SCHEDULED"]).default("DRAFT"),
});
export const campaignPatchBody = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  subject: z.string().trim().max(300).nullable().optional(),
  body: z.string().trim().min(1).max(20_000).optional(),
  audience: z.record(z.string(), z.any()).optional(),
  scheduledAt: z.coerce.date().nullable().optional(),
  status: z.nativeEnum(CampaignStatus).optional(),
});
export const campaignListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  status: z.nativeEnum(CampaignStatus).optional(),
  channel: CHANNEL.optional(),
  search: z.string().trim().max(200).optional(),
});

// ── GET /campaigns
export const listCampaigns = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof campaignListQuery>;
  const where: Prisma.CampaignWhereInput = {
    ...(q.status && { status: q.status }),
    ...(q.channel && { channel: q.channel }),
    ...(q.search && { name: { contains: q.search, mode: "insensitive" } }),
  };
  const [total, rows] = await Promise.all([
    prisma.campaign.count({ where }),
    prisma.campaign.findMany({
      where,
      select: {
        id: true,
        name: true,
        channel: true,
        stage: true,
        status: true,
        scheduledAt: true,
        dispatchedAt: true,
        dispatchedCount: true,
        createdAt: true,
        createdBy: { select: PERSON },
        _count: { select: { recipients: true } },
      },
      orderBy: { createdAt: "desc" },
      ...toSkipTake(q),
    }),
  ]);
  res.json({ success: true, data: rows, meta: pageMeta(total, q.page, q.limit) });
};

// ── POST /campaigns
export const createCampaign = async (req: Request, res: Response) => {
  const b = req.validatedBody as z.infer<typeof campaignBody>;
  const row = await prisma.campaign.create({
    data: {
      tenantId: req.user.tenantId,
      name: b.name,
      channel: b.channel,
      stage: b.stage,
      status: b.status,
      audience: b.audience as Prisma.InputJsonValue,
      subject: b.subject ?? null,
      body: b.body,
      scheduledAt: b.scheduledAt ?? null,
      createdById: req.user.id,
    },
    select: { id: true },
  });
  res.status(201).json({ success: true, data: row });
};

/** the per-status roll-up a campaign page shows (sent / delivered / opened / replied …) */
async function recipientRollup(campaignId: string) {
  const rows = await prisma.campaignRecipient.groupBy({
    by: ["status"],
    where: { campaignId },
    _count: { _all: true },
  });
  return Object.fromEntries(rows.map((r) => [r.status, r._count._all]));
}

// ── GET /campaigns/:id
export const getCampaign = async (req: Request, res: Response) => {
  const { id } = req.validatedParams as { id: string };
  const c = await prisma.campaign.findUnique({
    where: { id },
    select: {
      id: true, name: true, channel: true, stage: true, status: true,
      audience: true, subject: true, body: true, scheduledAt: true,
      dispatchedAt: true, dispatchedCount: true, createdAt: true,
      createdBy: { select: PERSON },
    },
  });
  if (!c) throw notFound("Campaign");
  res.json({ success: true, data: { ...c, recipients: await recipientRollup(id) } });
};

// ── PATCH /campaigns/:id
export const updateCampaign = async (req: Request, res: Response) => {
  const { id } = req.validatedParams as { id: string };
  const b = req.validatedBody as z.infer<typeof campaignPatchBody>;
  const found = await prisma.campaign.findUnique({ where: { id }, select: { id: true } });
  if (!found) throw notFound("Campaign");
  await prisma.campaign.update({
    where: { id },
    data: {
      ...(b.name !== undefined && { name: b.name }),
      ...(b.subject !== undefined && { subject: b.subject }),
      ...(b.body !== undefined && { body: b.body }),
      ...(b.audience !== undefined && { audience: b.audience as Prisma.InputJsonValue }),
      ...(b.scheduledAt !== undefined && { scheduledAt: b.scheduledAt }),
      ...(b.status !== undefined && { status: b.status }),
    },
  });
  res.json({ success: true });
};

// ── GET /campaigns/:id/audience-count — how many it would reach right now
export const audienceCount = async (req: Request, res: Response) => {
  const { id } = req.validatedParams as { id: string };
  const c = await prisma.campaign.findUnique({ where: { id }, select: { audience: true, channel: true } });
  if (!c) throw notFound("Campaign");
  const count = await prisma.clientSpoc.count({
    where: audienceWhere(c.audience as Record<string, unknown>, c.channel),
  });
  res.json({ success: true, data: { count } });
};
