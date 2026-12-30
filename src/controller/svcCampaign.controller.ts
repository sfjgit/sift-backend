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
import { lockAllows, sendLock } from "@/services/sendLock.service";
import { mobile10 } from "@/controller/whatsapp.controller";
import { followUpStops, type StopReason } from "@/services/followUpStop.service";

/** fill {{firstName}} / {{lastName}} / {{client}} in a template */
const merge = (tpl: string, r: { firstName: string; lastName: string | null; clientName: string }) =>
  tpl
    .replace(/\{\{\s*firstName\s*\}\}/g, r.firstName)
    .replace(/\{\{\s*lastName\s*\}\}/g, r.lastName ?? "")
    .replace(/\{\{\s*client\s*\}\}/g, r.clientName);

/** people who opted out on this channel (unsubscribed, or reported us): by SPOC, or by the same mobile / address */
async function optedOut(channel: "EMAIL" | "WHATSAPP") {
  const wa = channel === "WHATSAPP";
  const key = (r: { email: string | null; phone: string | null }) => (wa ? mobile10(r.phone) : (r.email ?? "").trim().toLowerCase());
  const seen = await prisma.campaignRecipient.findMany({
    where: {
      campaign: { channel },
      OR: [{ status: "UNSUBSCRIBED" }, { events: { some: { type: { in: ["UNSUBSCRIBED", "COMPLAINED"] } } } }],
    },
    select: { spocId: true, email: true, phone: true },
  });
  const spocs = new Set(seen.map((r) => r.spocId));
  const keys = new Set(seen.map(key).filter(Boolean));
  return (r: { spocId: string; email: string | null; phone: string | null }) => spocs.has(r.spocId) || keys.has(key(r));
}

type Copy = { id: string; provider: string; templateName: string; capacity: number; used: number };
/**
 * Which approved copy each message goes out with. A copy is good for `capacity` sends (100), so a bigger campaign is
 * spread over several; copies already handed out but not confirmed yet count as taken. No room left = null.
 */
async function shareCopies(copies: Copy[], rows: { id: string; waCopyId: string | null }[]) {
  const taken = await prisma.campaignRecipient.groupBy({
    by: ["waCopyId"],
    where: { waCopyId: { in: copies.map((c) => c.id) }, status: "PENDING", id: { notIn: rows.map((r) => r.id) } },
    _count: { _all: true },
  });
  const room = new Map(copies.map((c) => [c.id, c.capacity - c.used - (taken.find((t) => t.waCopyId === c.id)?._count._all ?? 0)]));
  const out = new Map<string, Copy | null>();
  const take = (rowId: string, c: Copy) => (out.set(rowId, c), room.set(c.id, room.get(c.id)! - 1));
  // a second pull keeps what the first one said
  for (const r of rows) {
    const c = copies.find((x) => x.id === r.waCopyId);
    if (c && room.get(c.id)! > 0) take(r.id, c);
  }
  const order = [...copies].sort((a, b) => room.get(b.id)! - room.get(a.id)!);
  for (const r of rows) {
    if (out.has(r.id)) continue;
    const c = order.find((x) => room.get(x.id)! > 0);
    if (c) take(r.id, c);
    else out.set(r.id, null);
  }
  const changed = new Map<string | null, string[]>();
  for (const r of rows) {
    const id = out.get(r.id)?.id ?? null;
    if (id !== r.waCopyId) changed.set(id, [...(changed.get(id) ?? []), r.id]);
  }
  for (const [waCopyId, ids] of changed) await prisma.campaignRecipient.updateMany({ where: { id: { in: ids }, status: "PENDING" }, data: { waCopyId } });
  return out;
}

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
      id: true, tenantId: true, channel: true, status: true, audience: true, scheduledAt: true,
      createdById: true, skipAlreadyCampaigned: true, createdAt: true,
      approval: { select: { id: true } },
      messages: { where: { stage }, select: { subject: true, body: true } },
      // WhatsApp: the approved template; the provider needs its approved NAME + variables, not text
      waProgramme: { select: { imageUrl: true } },
      waTemplate: {
        select: {
          headerType: true,
          copies: { where: { status: "approved" }, select: { id: true, provider: true, templateName: true, capacity: true, used: true } },
        },
      },
    },
  });
  if (!campaign) throw notFound("Campaign");
  // DRAFT is never handed out: a WhatsApp campaign is a DRAFT until its approvers have decided
  if (!["SCHEDULED", "RUNNING"].includes(campaign.status))
    throw ApiError(409, `Campaign is ${campaign.status}`, "NOT_SENDABLE");
  if (campaign.scheduledAt && campaign.scheduledAt > new Date())
    throw ApiError(409, `Campaign is scheduled for ${campaign.scheduledAt.toISOString()}`, "NOT_DUE");
  const lock = sendLock();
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
        spocId: true,
        email: true,
        phone: true,
        senderEmail: true,
        subject: true,
        body: true,
        waCopyId: true,
        spoc: { select: { firstName: true, lastName: true, designation: true, client: { select: { name: true } } } },
      },
    });

    // a recipient with no text of its own and no campaign text for this stage has nothing to send
    const withText = recipients.filter((r) => r.body || message);
    if (recipients.length && !withText.length) throw ApiError(404, `This campaign has no ${stage} message`, "NO_MESSAGE");
    const stopped = { meeting: 0, replied: 0, optedOut: 0 };
    for (const why of stops.values()) stopped[why]++;
    // 🔒 test lock: only the numbers / addresses named on the server; everybody else simply keeps waiting
    const mine = withText.filter((r) => lockAllows(lock, campaign.channel, campaign.channel === "WHATSAPP" ? r.phone : r.email));
    // never to somebody who opted out: closed as failed with the reason, so the campaign can finish
    const isOut = mine.length ? await optedOut(campaign.channel) : () => false;
    const out = mine.filter(isOut);
    if (out.length) {
      stopped.optedOut = out.length;
      const at = new Date();
      await prisma.campaignRecipient.updateMany({ where: { id: { in: out.map((r) => r.id) }, status: "PENDING" }, data: { status: "FAILED", lastEventAt: at } });
      await prisma.messageEvent.createMany({ data: out.map((r) => ({ recipientId: r.id, type: "FAILED" as const, at, raw: { reason: "Opted out earlier: not sent" } })) });
    }
    const sendable = mine.filter((r) => !isOut(r));
    const template = campaign.channel === "WHATSAPP" ? campaign.waTemplate : null;
    const copies = template && sendable.length ? await shareCopies(template.copies, sendable) : new Map<string, Copy | null>();
    return { stopped, list: sendable.map((r) => {
      const who = {
        firstName: r.spoc.firstName,
        lastName: r.spoc.lastName,
        clientName: r.spoc.client.name,
      };
      const copy = copies.get(r.id);
      return {
        recipientId: r.id,
        to: campaign.channel === "WHATSAPP" ? r.phone : r.email,
        // E4: the mailbox Create & Assign picked for this SPOC (null = n8n's default sender)
        from: r.senderEmail,
        subject: r.body ? r.subject : message?.subject ? merge(message.subject, who) : null,
        body: r.body ? r.body : merge(message!.body, who),
        // WhatsApp template send: {{1}} name · {{2}} designation · {{3}} organisation (CASPA template_vars)
        ...(template && {
          template: copy
            ? {
                name: copy.templateName,
                provider: copy.provider,
                vars: { "1": r.spoc.firstName, "2": r.spoc.designation ?? "", "3": r.spoc.client.name },
                headerImageUrl: template.headerType === "image" ? (campaign.waProgramme?.imageUrl ?? null) : null,
              }
            : null,
        }),
      };
    }) };
  });

  res.json({
    success: true,
    // stopped (BG14): SPOCs left out of this follow-up because they booked a meeting / replied; optedOut: at any stage
    data: { testOnly: !!lock, channel: campaign.channel, stage, count: data.list.length, stopped: data.stopped, recipients: data.list },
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
  let marked = 0;
  await runInTenant(campaign.tenantId, async () => {
    // confirmed once: a repeated call changes nothing and is not counted again
    const rows = new Map(
      (
        await prisma.campaignRecipient.findMany({
          where: { id: { in: body.sent.map((s) => s.recipientId) }, campaignId: campaign.id, sentAt: null, status: { notIn: ["FAILED", "BOUNCED"] } },
          select: { id: true, waCopyId: true },
        })
      ).map((r) => [r.id, r]),
    );
    const copies = new Map<string, number>();
    for (const s of body.sent) {
      const row = rows.get(s.recipientId);
      if (!row) continue;
      const ids = {
        sentAt: now,
        ...(s.providerMessageId && { providerMessageId: s.providerMessageId }),
        ...(s.senderEmail && { senderEmail: s.senderEmail }),
      };
      const { count } = await prisma.campaignRecipient.updateMany({ where: { id: row.id, sentAt: null, status: "PENDING" }, data: { ...ids, status: "SENT", lastEventAt: now } });
      // the provider's "delivered" can arrive before this call: keep that status, only add when it was sent
      const late = count ? 0 : (await prisma.campaignRecipient.updateMany({ where: { id: row.id, sentAt: null }, data: ids })).count;
      if (!count && !late) continue;
      marked++;
      if (row.waCopyId) copies.set(row.waCopyId, (copies.get(row.waCopyId) ?? 0) + 1);
    }
    // each approved copy of a WhatsApp template is good for a fixed number of sends
    for (const [id, n] of copies) await prisma.waTemplateCopy.update({ where: { id }, data: { used: { increment: n } } });
    if (marked)
      await prisma.campaign.update({
        where: { id: campaign.id },
        data: { status: "RUNNING", dispatchedAt: now, dispatchedCount: { increment: marked } },
      });
  });
  res.json({ success: true, data: { marked } });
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
  const lock = sendLock();
  const rows = await prisma.campaign.findMany({
    where: {
      status: { in: ["SCHEDULED", "RUNNING"] },
      OR: [{ scheduledAt: null }, { scheduledAt: { lte: now } }],
      // a WhatsApp template campaign is one message per person, all known from the start: finished when nobody is waiting.
      // Without this the oldest 200, long finished, would hide every new one.
      NOT: { waTemplateId: { not: null }, recipients: { none: { status: "PENDING" } } },
      // 🔒 test lock: only campaigns with one of the test numbers / addresses still waiting
      ...(lock && {
        recipients: {
          some: { status: "PENDING", OR: [...lock.mobiles.map((m) => ({ phone: { endsWith: m } })), ...lock.emails.map((e) => ({ email: { equals: e, mode: "insensitive" as const } }))] },
        },
      }),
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
