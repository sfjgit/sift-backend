// File: campaign.controller.ts
// Path: src/controller/campaign.controller.ts
//
// Campaigns — a sequence of messages (Fresh + FU1..FU5) to many SPOCs on one channel.
//
// Reshaped 12 Dec 2026 to match CASPA: a campaign holds ONE MESSAGE PER STAGE, written together
// at creation (usually from a reusable CampaignTemplate), and a SPOC gets one recipient row per
// stage — the shape of CASPA's tbl_campaign_log. Before this it was one message per campaign,
// which meant creating six campaigns to do what CASPA does in one action.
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
import { CampaignChannel, CampaignStage, CampaignStatus, OutreachTrack, Prisma } from "@prisma/client";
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

  // An explicit list, handed over from the workspace: you ticked these people, so the campaign
  // is for exactly these people. It NARROWS — the contact and approval rules above still apply,
  // because a ticked row with no e-mail is still a row the send would fail on. The audience
  // stays a filter rather than a frozen list, so the count stays honest if a row changes.
  const ids = arr("spocIds");
  if (ids) w.id = { in: ids.slice(0, 5000) };
  return w;
}

const CHANNEL = z.nativeEnum(CampaignChannel);

/** one stage's text — a campaign carries up to six of these */
const messageInput = z.object({
  stage: z.nativeEnum(CampaignStage),
  subject: z.string().trim().max(300).nullable().optional(),
  body: z.string().trim().min(1).max(20_000),
});

export const campaignBody = z.object({
  name: z.string().trim().min(1).max(200),
  channel: CHANNEL.default("EMAIL"),
  audience: z.record(z.string(), z.any()),
  /// write the whole sequence at once. Built from a template, or typed by hand, or both.
  messages: z.array(messageInput).min(1).max(6),
  /// the template this was built from — recorded, but the text is copied, never referenced
  templateId: z.string().uuid().nullable().optional(),
  skipAlreadyCampaigned: z.boolean().default(true),
  scheduledAt: z.coerce.date().nullable().optional(),
  status: z.enum(["DRAFT", "SCHEDULED"]).default("DRAFT"),
  /// CSR coverage track (CASPA outreach_track); only CSR campaigns set it
  outreachTrack: z.nativeEnum(OutreachTrack).nullable().optional(),
  /// path to a file sent with the mail (brochure / deck); the file lives in S3 / n8n, not sift
  attachmentPath: z.string().trim().max(500).nullable().optional(),
});
export const campaignPatchBody = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  messages: z.array(messageInput).min(1).max(6).optional(),
  audience: z.record(z.string(), z.any()).optional(),
  skipAlreadyCampaigned: z.boolean().optional(),
  scheduledAt: z.coerce.date().nullable().optional(),
  status: z.nativeEnum(CampaignStatus).optional(),
  outreachTrack: z.nativeEnum(OutreachTrack).nullable().optional(),
  attachmentPath: z.string().trim().max(500).nullable().optional(),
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
        campaignNo: true,
        channel: true,
        status: true,
        scheduledAt: true,
        dispatchedAt: true,
        dispatchedCount: true,
        createdAt: true,
        createdBy: { select: PERSON },
        _count: { select: { recipients: true, messages: true } },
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

  // a readable number per year, the way CASPA's campaign_no reads
  const year = new Date().getFullYear();
  const soFar = await prisma.campaign.count({ where: { createdAt: { gte: new Date(`${year}-01-01`) } } });
  const campaignNo = `CMP-${year}-${String(soFar + 1).padStart(4, "0")}`;

  const row = await prisma.campaign.create({
    data: {
      tenantId: req.user.tenantId,
      name: b.name,
      campaignNo,
      channel: b.channel,
      status: b.status,
      audience: b.audience as Prisma.InputJsonValue,
      templateId: b.templateId ?? null,
      skipAlreadyCampaigned: b.skipAlreadyCampaigned,
      scheduledAt: b.scheduledAt ?? null,
      outreachTrack: b.outreachTrack ?? null,
      attachmentPath: b.attachmentPath ?? null,
      createdById: req.user.id,
      // the whole sequence is written now; editing a template later never changes a sent campaign
      messages: {
        create: b.messages.map((m) => ({
          stage: m.stage,
          subject: m.subject ?? null,
          body: m.body,
        })),
      },
    },
    select: { id: true, campaignNo: true },
  });
  res.status(201).json({ success: true, data: row });
};

/** the per-status roll-up a campaign page shows (sent / delivered / opened / replied …) */
async function recipientRollup(campaignId: string) {
  const rows = await prisma.campaignRecipient.groupBy({
    by: ["stage", "status"],
    where: { campaignId },
    _count: { _all: true },
  });
  // { total: {SENT: 4, …}, byStage: { FRESH: {SENT: 4}, FU1: {…} } }
  const total: Record<string, number> = {};
  const byStage: Record<string, Record<string, number>> = {};
  for (const r of rows) {
    total[r.status] = (total[r.status] ?? 0) + r._count._all;
    byStage[r.stage] = { ...(byStage[r.stage] ?? {}), [r.status]: r._count._all };
  }
  return { total, byStage };
}

// ── GET /campaigns/:id
export const getCampaign = async (req: Request, res: Response) => {
  const { id } = req.validatedParams as { id: string };
  const c = await prisma.campaign.findUnique({
    where: { id },
    select: {
      id: true, name: true, campaignNo: true, channel: true, status: true,
      audience: true, scheduledAt: true, skipAlreadyCampaigned: true,
      outreachTrack: true, attachmentPath: true,
      dispatchedAt: true, dispatchedCount: true, createdAt: true,
      createdBy: { select: PERSON },
      template: { select: { id: true, name: true } },
      messages: { select: { stage: true, subject: true, body: true }, orderBy: { stage: "asc" } },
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
  await prisma.$transaction(async (tx) => {
    await tx.campaign.update({
      where: { id },
      data: {
        ...(b.name !== undefined && { name: b.name }),
        ...(b.audience !== undefined && { audience: b.audience as Prisma.InputJsonValue }),
        ...(b.skipAlreadyCampaigned !== undefined && { skipAlreadyCampaigned: b.skipAlreadyCampaigned }),
        ...(b.scheduledAt !== undefined && { scheduledAt: b.scheduledAt }),
        ...(b.status !== undefined && { status: b.status }),
        ...(b.outreachTrack !== undefined && { outreachTrack: b.outreachTrack }),
        ...(b.attachmentPath !== undefined && { attachmentPath: b.attachmentPath }),
      },
    });
    // the sequence is replaced as a whole — simpler than diffing six stages
    if (b.messages) {
      await tx.campaignMessage.deleteMany({ where: { campaignId: id } });
      await tx.campaignMessage.createMany({
        data: b.messages.map((m) => ({
          campaignId: id,
          stage: m.stage,
          subject: m.subject ?? null,
          body: m.body,
        })),
      });
    }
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

// ── templates ────────────────────────────────────────────────────────────────
//
// A reusable Fresh + FU1..FU5 sequence (CASPA's email_templates). Picking one on a new campaign
// COPIES its text into that campaign's messages — editing a template later never changes a
// campaign that already went out.

export const templateBody = z.object({
  name: z.string().trim().min(1).max(200),
  channel: CHANNEL.default("EMAIL"),
  isActive: z.boolean().default(true),
  messages: z
    .array(
      z.object({
        stage: z.nativeEnum(CampaignStage),
        subject: z.string().trim().max(300).nullable().optional(),
        body: z.string().trim().min(1).max(20_000),
      }),
    )
    .min(1)
    .max(6),
});

const TEMPLATE_SELECT = {
  id: true,
  name: true,
  channel: true,
  isActive: true,
  createdAt: true,
  createdBy: { select: PERSON },
  messages: { select: { stage: true, subject: true, body: true }, orderBy: { stage: "asc" as const } },
} as const satisfies Prisma.CampaignTemplateSelect;

export const listTemplates = async (req: Request, res: Response) => {
  const rows = await prisma.campaignTemplate.findMany({
    where: { isActive: true },
    select: TEMPLATE_SELECT,
    orderBy: { name: "asc" },
  });
  res.json({ success: true, data: rows });
};

export const createTemplate = async (req: Request, res: Response) => {
  const b = req.validatedBody as z.infer<typeof templateBody>;
  const row = await prisma.campaignTemplate.create({
    data: {
      tenantId: req.user.tenantId,
      name: b.name,
      channel: b.channel,
      isActive: b.isActive,
      createdById: req.user.id,
      messages: {
        create: b.messages.map((m) => ({ stage: m.stage, subject: m.subject ?? null, body: m.body })),
      },
    },
    select: { id: true },
  });
  res.status(201).json({ success: true, data: row });
};

export const updateTemplate = async (req: Request, res: Response) => {
  const { id } = req.validatedParams as { id: string };
  const b = req.validatedBody as z.infer<typeof templateBody>;
  const found = await prisma.campaignTemplate.findUnique({ where: { id }, select: { id: true } });
  if (!found) throw notFound("Template");
  await prisma.$transaction(async (tx) => {
    await tx.campaignTemplate.update({
      where: { id },
      data: { name: b.name, channel: b.channel, isActive: b.isActive },
    });
    await tx.campaignTemplateMessage.deleteMany({ where: { templateId: id } });
    await tx.campaignTemplateMessage.createMany({
      data: b.messages.map((m) => ({
        templateId: id,
        stage: m.stage,
        subject: m.subject ?? null,
        body: m.body,
      })),
    });
  });
  res.json({ success: true });
};
