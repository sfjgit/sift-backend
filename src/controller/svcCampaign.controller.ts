// File: svcCampaign.controller.ts
// Path: src/controller/svcCampaign.controller.ts
//
// The service-key surface for campaigns — what n8n and the email / WhatsApp provider talk to.
// NOT user JWT: X-Service-Key, same as the pipeline. See docs/N8N_CAMPAIGN_API.md.
//
// Three jobs, matching the real flow:
//   1. n8n PULLS the audience          GET  /svc/campaigns/:id/audience?stage=FRESH
//      (a campaign now holds a message per stage — n8n asks for the one it is sending today)
//      → we resolve the campaign's filter to live SPOCs, write them as PENDING recipients,
//        and hand back the list with the merge fields and the body to send.
//   2. n8n CONFIRMS the dispatch       POST /svc/campaigns/:id/dispatched
//      → it tells us which recipients it queued, with the provider's message id for each.
//        That id is how the provider's webhooks find their way back.
//   3. the PROVIDER reports by webhook  POST /svc/webhooks/:channel
//      → delivered / opened / clicked / replied / bounced. We append the event and move the
//        recipient forward. THIS is the source of the stats — n8n never sees them.
//
// We are the source of truth. n8n runs; the provider reports; we record.

import { Request, Response } from "express";
import { z } from "zod";
import { CampaignStage, MessageEventType, Prisma, RecipientStatus } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { wakePlans } from "@/services/waDailyPlan.service";
import { ApiError, notFound } from "@/utils/httpError";
import { runInTenant } from "@/utils/prisma/tenant";
import { audienceWhere } from "@/controller/campaign.controller";
import { followUpStops, type StopReason } from "@/services/followUpStop.service";

/** fill {{firstName}} / {{lastName}} / {{client}} in a template */
const merge = (tpl: string, r: { firstName: string; lastName: string | null; clientName: string }) =>
  tpl
    .replace(/\{\{\s*firstName\s*\}\}/g, r.firstName)
    .replace(/\{\{\s*lastName\s*\}\}/g, r.lastName ?? "")
    .replace(/\{\{\s*client\s*\}\}/g, r.clientName);

// ── 1. GET /svc/campaigns/:id/audience  (n8n pulls who to send to)
export const svcAudience = async (req: Request, res: Response) => {
  const id = String(req.params.id ?? "");
  const stage = (String(req.query.stage ?? "FRESH").toUpperCase() as CampaignStage) || "FRESH";
  if (!["FRESH", "FU1", "FU2", "FU3", "FU4", "FU5"].includes(stage))
    throw ApiError(400, "stage must be FRESH or FU1..FU5", "BAD_STAGE");

  // the campaign is looked up without tenant scope (service context), then everything else
  // runs inside its tenant so the SPOC query is correctly isolated
  const campaign = await prisma.campaign.findUnique({
    where: { id },
    select: {
      id: true, tenantId: true, channel: true, status: true, audience: true,
      createdById: true, skipAlreadyCampaigned: true, createdAt: true,
      approval: { select: { id: true } },
      messages: { where: { stage }, select: { subject: true, body: true } },
      // WhatsApp: the approved template; the provider needs its approved NAME + variables, not text
      waProgramme: { select: { imageUrl: true } },
      waTemplate: {
        select: {
          headerType: true,
          copies: { where: { status: "approved" }, select: { provider: true, templateName: true, capacity: true, used: true } },
        },
      },
    },
  });
  if (!campaign) throw notFound("Campaign");
  if (!["SCHEDULED", "RUNNING", "DRAFT"].includes(campaign.status))
    throw ApiError(409, `Campaign is ${campaign.status}`, "NOT_SENDABLE");
  // the campaign's own text for this stage; Create & Assign (E4) personalised campaigns have none —
  // each recipient carries its mails (FRESH row: subject/body + stageContent for the follow-ups)
  const message = campaign.messages[0] ?? null;

  const data = await runInTenant(campaign.tenantId, async () => {
    // ✅ under approval (E10): only the SPOCs every level approved — the list was fixed when it was submitted
    const approved = campaign.approval
      ? (
          await prisma.campaignApprovalSpoc.findMany({
            where: { approvalId: campaign.approval.id, status: "approved" },
            select: { spocId: true },
          })
        ).map((x) => x.spocId)
      : null;

    // CASPA's duplicate guard: skip anyone this campaign's creator has already written to
    let alreadyDone: string[] = [];
    if (campaign.skipAlreadyCampaigned && !approved) {
      const prior = await prisma.campaignRecipient.findMany({
        where: {
          campaign: { createdById: campaign.createdById, id: { not: campaign.id } },
          status: { not: "PENDING" },
        },
        select: { spocId: true },
        distinct: ["spocId"],
        take: 20000,
      });
      alreadyDone = prior.map((r) => r.spocId);
    }

    const found = await prisma.clientSpoc.findMany({
      where: {
        AND: approved
          ? [{ id: { in: approved } }]
          : [
              audienceWhere(campaign.audience as Record<string, unknown>, campaign.channel),
              ...(alreadyDone.length ? [{ id: { notIn: alreadyDone } }] : []),
            ],
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        clientId: true,
        client: { select: { name: true } },
      },
      take: 5000,
    });

    // BG14: a follow-up never goes to a SPOC who booked a meeting, replied, unsubscribed or bounced
    let stops = new Map<string, StopReason>();
    if (stage !== "FRESH") {
      const waiting = await prisma.campaignRecipient.findMany({
        where: { campaignId: campaign.id, stage, status: "PENDING" },
        select: { spocId: true },
      });
      stops = await followUpStops(campaign.id, campaign.createdAt, [...new Set([...found.map((s) => s.id), ...waiting.map((w) => w.spocId)])]);
    }
    const spocs = found.filter((s) => !stops.has(s.id));

    // materialise them as recipients once (unique on campaign+spoc), so a second pull is safe
    // a follow-up row takes the FRESH row's sender and, when written up front (E4), its own text
    const fresh =
      stage === "FRESH" || !spocs.length
        ? new Map<string, { senderEmail: string | null; stageContent: Prisma.JsonValue }>()
        : new Map(
            (
              await prisma.campaignRecipient.findMany({
                where: { campaignId: campaign.id, stage: "FRESH", spocId: { in: spocs.map((s) => s.id) } },
                select: { spocId: true, senderEmail: true, stageContent: true },
              })
            ).map((r) => [r.spocId, r]),
          );
    if (spocs.length)
      await prisma.campaignRecipient.createMany({
        data: spocs.map((s) => {
          const f = fresh.get(s.id);
          const own = (f?.stageContent as Record<string, { subject?: string | null; body?: string }> | null)?.[stage];
          return {
            campaignId: campaign.id,
            spocId: s.id,
            clientId: s.clientId,
            stage,
            email: s.email,
            phone: s.phone,
            status: "PENDING" as const,
            senderEmail: f?.senderEmail ?? null,
            subject: own?.subject ?? null,
            body: own?.body ?? null,
          };
        }),
        skipDuplicates: true,
      });

    // only hand n8n the ones not already sent
    const recipients = await prisma.campaignRecipient.findMany({
      where: {
        campaignId: campaign.id, stage, status: "PENDING",
        // BG21: a fresh mail rejected in review is not sent
        ...(stage === "FRESH" && { OR: [{ fmReviewStatus: null }, { fmReviewStatus: { not: "rejected" } }] }),
        AND: [...(approved ? [{ spocId: { in: approved } }] : []), ...(stops.size ? [{ spocId: { notIn: [...stops.keys()] } }] : [])],
      },
      select: {
        id: true,
        email: true,
        phone: true,
        senderEmail: true,
        subject: true,
        body: true,
        spoc: { select: { firstName: true, lastName: true, designation: true, client: { select: { name: true } } } },
      },
    });

    // the copy with the most room left (CASPA rotates copies; each is good for `capacity` sends)
    const copy = campaign.waTemplate?.copies
      .filter((c) => c.used < c.capacity)
      .sort((a, b) => b.capacity - b.used - (a.capacity - a.used))[0];

    // a recipient with no text of its own and no campaign text for this stage has nothing to send
    const sendable = recipients.filter((r) => r.body || message);
    if (recipients.length && !sendable.length) throw ApiError(404, `This campaign has no ${stage} message`, "NO_MESSAGE");
    const stopped = { meeting: 0, replied: 0 };
    for (const why of stops.values()) stopped[why]++;
    return { stopped, list: sendable.map((r) => {
      const who = {
        firstName: r.spoc.firstName,
        lastName: r.spoc.lastName,
        clientName: r.spoc.client.name,
      };
      return {
        recipientId: r.id,
        to: campaign.channel === "WHATSAPP" ? r.phone : r.email,
        // E4: the mailbox Create & Assign picked for this SPOC (null = n8n's default sender)
        from: r.senderEmail,
        subject: r.body ? r.subject : message?.subject ? merge(message.subject, who) : null,
        body: r.body ? r.body : merge(message!.body, who),
        // WhatsApp template send: {{1}} name · {{2}} designation · {{3}} organisation (CASPA template_vars)
        ...(campaign.channel === "WHATSAPP" && campaign.waTemplate && {
          template: copy
            ? {
                name: copy.templateName,
                provider: copy.provider,
                vars: { "1": r.spoc.firstName, "2": r.spoc.designation ?? "", "3": r.spoc.client.name },
                headerImageUrl: campaign.waTemplate.headerType === "image" ? (campaign.waProgramme?.imageUrl ?? null) : null,
              }
            : null,
        }),
      };
    }) };
  });

  res.json({
    success: true,
    // stopped (BG14): SPOCs left out of this follow-up because they booked a meeting / replied
    data: { channel: campaign.channel, stage, count: data.list.length, stopped: data.stopped, recipients: data.list },
  });
};

// ── 2. POST /svc/campaigns/:id/dispatched  (n8n confirms what it queued)
const dispatchBody = z.object({
  sent: z
    .array(
      z.object({
        recipientId: z.string().uuid(),
        providerMessageId: z.string().max(300).optional(),
        senderEmail: z.string().trim().max(300).optional(),
      }),
    )
    .min(1)
    .max(5000),
});
export const svcDispatched = async (req: Request, res: Response) => {
  const id = String(req.params.id ?? "");
  const body = dispatchBody.parse(req.body);
  const campaign = await prisma.campaign.findUnique({ where: { id }, select: { id: true, tenantId: true } });
  if (!campaign) throw notFound("Campaign");

  const now = new Date();
  await runInTenant(campaign.tenantId, async () => {
    for (const s of body.sent) {
      await prisma.campaignRecipient.updateMany({
        where: { id: s.recipientId, campaignId: campaign.id },
        data: {
          status: "SENT",
          sentAt: now,
          lastEventAt: now,
          ...(s.providerMessageId && { providerMessageId: s.providerMessageId }),
          ...(s.senderEmail && { senderEmail: s.senderEmail }),
        },
      });
    }
    await prisma.campaign.update({
      where: { id: campaign.id },
      data: {
        status: "RUNNING",
        dispatchedAt: now,
        dispatchedCount: { increment: body.sent.length },
      },
    });
  });
  res.json({ success: true, data: { marked: body.sent.length } });
};

// ── 3. POST /svc/webhooks/:channel  (the provider reports — the real stats)
//
// A provider posts one or many events. Each names the recipient by the providerMessageId we
// stored on dispatch (or the recipientId directly, if n8n passed ours through). We append the
// raw event and advance the recipient's furthest-reached status.
const EVENT_RANK: Record<MessageEventType, number> = {
  QUEUED: 0, SENT: 1, DELIVERED: 2, OPENED: 3, CLICKED: 4, REPLIED: 5,
  BOUNCED: 2, FAILED: 1, UNSUBSCRIBED: 3, COMPLAINED: 3,
};
const STATUS_OF: Partial<Record<MessageEventType, RecipientStatus>> = {
  DELIVERED: "DELIVERED", OPENED: "OPENED", CLICKED: "CLICKED", REPLIED: "REPLIED",
  BOUNCED: "BOUNCED", FAILED: "FAILED", UNSUBSCRIBED: "UNSUBSCRIBED", SENT: "SENT",
};
const webhookBody = z.object({
  events: z
    .array(
      z.object({
        providerMessageId: z.string().max(300).optional(),
        recipientId: z.string().uuid().optional(),
        type: z.nativeEnum(MessageEventType),
        at: z.coerce.date().optional(),
        raw: z.any().optional(),
      }),
    )
    .min(1)
    .max(2000),
});

export const svcWebhook = async (req: Request, res: Response) => {
  const body = webhookBody.parse(req.body);
  let applied = 0;
  let unmatched = 0;

  for (const e of body.events) {
    // find the recipient without tenant scope (the provider knows nothing about tenants),
    // then do the write inside that recipient's tenant
    const rec = e.recipientId
      ? await prisma.campaignRecipient.findUnique({
          where: { id: e.recipientId },
          select: { id: true, status: true, campaign: { select: { tenantId: true } } },
        })
      : e.providerMessageId
        ? await prisma.campaignRecipient.findFirst({
            where: { providerMessageId: e.providerMessageId },
            select: { id: true, status: true, campaign: { select: { tenantId: true } } },
          })
        : null;
    if (!rec) {
      unmatched += 1;
      continue;
    }

    const at = e.at ?? new Date();
    const tenantId = rec.campaign.tenantId;
    await runInTenant(tenantId, async () => {
      await prisma.messageEvent.create({
        data: { recipientId: rec.id, type: e.type, at, raw: (e.raw ?? undefined) as Prisma.InputJsonValue },
      });
      const next = STATUS_OF[e.type];
      const forward = next && EVENT_RANK[e.type] >= (EVENT_RANK[rec.status as MessageEventType] ?? 0);
      const stamp: Prisma.CampaignRecipientUpdateInput = { lastEventAt: at };
      if (e.type === "DELIVERED") stamp.deliveredAt = at;
      if (e.type === "OPENED") stamp.openedAt = at;
      if (e.type === "REPLIED") {
        stamp.repliedAt = at;
        // a reply is the signal to call them — CASPA's Call Priority
        stamp.spoc = { update: { callPriority: true, callPriorityAt: at } };
      }
      await prisma.campaignRecipient.update({
        where: { id: rec.id },
        data: { ...stamp, ...(forward && next ? { status: next } : {}) },
      });
    });
    applied += 1;
  }

  res.json({ success: true, data: { applied, unmatched } });
};

// ── 0. GET /svc/campaigns/due  (n8n asks what to send: scheduled, due, with someone still pending)
export const svcDue = async (_req: Request, res: Response) => {
  await wakePlans(); // 🔁 daily WhatsApp plans: make the batches that are due (they wait for approval, never listed here yet)
  const now = new Date();
  const rows = await prisma.campaign.findMany({
    where: {
      status: { in: ["SCHEDULED", "RUNNING"] },
      OR: [{ scheduledAt: null }, { scheduledAt: { lte: now } }],
    },
    select: {
      id: true, campaignNo: true, name: true, channel: true, status: true, scheduledAt: true, tenantId: true,
      waTemplateId: true,
      _count: { select: { recipients: { where: { status: "PENDING" } } } },
    },
    orderBy: { scheduledAt: "asc" },
    take: 200,
  });
  res.json({
    success: true,
    data: rows.map((r) => ({
      id: r.id, campaignNo: r.campaignNo, name: r.name, channel: r.channel, status: r.status, scheduledAt: r.scheduledAt,
      templateSend: !!r.waTemplateId,
      pending: r._count.recipients,
    })),
  });
};
