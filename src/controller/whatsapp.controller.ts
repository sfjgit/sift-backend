// File: whatsapp.controller.ts
//
// CASPA's WhatsApp icon (combined_spoc_dashboard.php ?wa_ajax=messages|send), the sift way:
//   GET  /whatsapp/messages  the approved messages a salesperson may send (programme + template
//                            with a provider copy that still has room) — CASPA wa_messages()
//   POST /whatsapp/send      ticked SPOCs (1 … 5,000) + a message → refused per CASPA's rules,
//                            the rest QUEUED as one WHATSAPP campaign that n8n sends
//   GET  /whatsapp/queue     what I queued and where each one stands — CASPA "My Scheduled"
// sift never talks to the provider. n8n pulls the queue (/svc/campaigns/due → audience).

import { NOT_PERSONAL_TEXT, personalOk } from "@/services/waPersonal.service";
import type { Request, Response } from "express";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { ApiError } from "@/utils/httpError";
import { logClientActivity } from "@/services/clientActivity.service";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";

/** CASPA b2ispoc_mobile10: the last 10 digits of an Indian mobile, or "" */
export const mobile10 = (raw: string | null | undefined) => {
  const d = String(raw ?? "").replace(/\D/g, "");
  const ten = d.length > 10 ? d.slice(-10) : d;
  return /^[6-9]\d{9}$/.test(ten) ? ten : "";
};

// the B2B list's messages (CASPA called B2B "CSR" / Enterprise) and the ALL-list ones
const LISTS = ["B2B", "ALL"]; // WaProgramme.recordType = the BU it is for (CASPA called B2B "CSR" / Enterprise)

/** the template a programme sends: the default approved one, else the highest priority */
const pickTemplate = <T extends { isDefault: boolean; priority: number }>(ts: T[]) =>
  [...ts].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || b.priority - a.priority)[0];

const offered = async (tenantId: string) => {
  const progs = await prisma.waProgramme.findMany({
    where: { tenantId, status: "approved", isCurrent: true, recordType: { in: LISTS } },
    select: {
      id: true, name: true, serviceLine: true, recordType: true, category: true, summary: true, imageUrl: true, bookingUrl: true,
      templates: {
        where: { status: "approved" },
        select: {
          id: true, isDefault: true, priority: true, headerType: true, bodyText: true, footerText: true, buttons: true,
          copies: { where: { status: "approved" }, select: { capacity: true, used: true } },
        },
      },
    },
    orderBy: { name: "asc" },
  });
  return progs
    .map((p) => {
      const t = pickTemplate(p.templates);
      const room = t ? t.copies.reduce((n, c) => n + Math.max(0, c.capacity - c.used), 0) : 0;
      return {
        id: p.id, name: p.name, serviceLine: p.serviceLine, bu: p.recordType, category: p.category, summary: p.summary,
        imageUrl: p.imageUrl, bookingUrl: p.bookingUrl, room,
        template: t ? { id: t.id, headerType: t.headerType, body: t.bodyText, footer: t.footerText, buttons: t.buttons } : null,
      };
    })
    .filter((p) => p.template && p.room > 0); // "approved, with room left"
};
/** the approved messages with room left — also what WA Create Campaign (G2) schedules */
export const offeredWaMessages = offered;

export const listWaMessages = async (req: Request, res: Response) => {
  res.json({ success: true, data: await offered(req.user.tenantId) });
};

export const waSendBody = z.object({
  spocIds: z.array(z.string().uuid()).min(1).max(5000),
  programmeId: z.string().uuid(),
});

type Refusal = { spocId: string; name: string; code: "wrong_list" | "no_number" | "not_personal" | "duplicate" | "already_messaged" | "no_room"; text: string };
const TEXT: Record<Refusal["code"], string> = {
  wrong_list: "Not a contact you can message from here",
  no_number: "No valid 10-digit mobile",
  not_personal: NOT_PERSONAL_TEXT, // SL13 (KaaS / TaaS / OEM SPOCs)
  duplicate: "Same mobile as another contact in this send",
  already_messaged: "Already sent this message",
  no_room: "The approved copies of this message are used up",
};

export const sendWhatsapp = async (req: Request, res: Response) => {
  const b = req.validatedBody as z.infer<typeof waSendBody>;
  const ids = [...new Set(b.spocIds)];
  const msg = (await offered(req.user.tenantId)).find((m) => m.id === b.programmeId);
  if (!msg) throw ApiError(409, "That message is not available any more. Close this and choose again.", "MESSAGE_GONE");

  // only SPOCs this person can see (the roster's scope) — CASPA: own contacts, super admin anybody's
  const scope = await spocListWhere(req, EMPTY_LIST_QUERY);
  const spocs = await prisma.clientSpoc.findMany({
    where: { AND: [scope, { id: { in: ids } }] },
    select: { id: true, firstName: true, lastName: true, phone: true, clientId: true, serviceLine: { select: { code: true } } },
  });
  const byId = new Map(spocs.map((s) => [s.id, s]));
  const personal = await personalOk(req.user.tenantId, spocs); // SL13: CASPA b2ispoc_waKeepPersonal
  const nameOf = (s: { firstName: string; lastName: string | null }) => [s.firstName, s.lastName].filter(Boolean).join(" ");

  // CASPA's "already_messaged": this programme already went (or is queued) to the SPOC
  const prior = new Set(
    (
      await prisma.campaignRecipient.findMany({
        where: { spocId: { in: ids }, campaign: { channel: "WHATSAPP", waProgrammeId: msg.id }, status: { notIn: ["FAILED", "BOUNCED"] } },
        select: { spocId: true },
        distinct: ["spocId"],
      })
    ).map((r) => r.spocId),
  );

  const refused: Refusal[] = [];
  const accepted: { id: string; clientId: string; phone: string; name: string }[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const s = byId.get(id);
    if (!s) { refused.push({ spocId: id, name: "—", code: "wrong_list", text: TEXT.wrong_list }); continue; }
    const m = mobile10(s.phone);
    const r = (code: Refusal["code"]) => refused.push({ spocId: id, name: nameOf(s), code, text: TEXT[code] });
    if (!m) { r("no_number"); continue; }
    if (!personal.get(id)) { r("not_personal"); continue; }
    if (seen.has(m)) { r("duplicate"); continue; }
    if (prior.has(id)) { r("already_messaged"); continue; }
    if (accepted.length >= msg.room) { r("no_room"); continue; }
    seen.add(m);
    accepted.push({ id, clientId: s.clientId, phone: m, name: nameOf(s) });
  }

  let campaignId: string | null = null;
  if (accepted.length) {
    const now = new Date();
    const year = now.getFullYear();
    const soFar = await prisma.campaign.count({ where: { createdAt: { gte: new Date(`${year}-01-01`) } } });
    campaignId = await prisma.$transaction(async (tx) => {
      const c = await tx.campaign.create({
        data: {
          tenantId: req.user.tenantId,
          name: `WhatsApp · ${msg.name} · ${now.toISOString().slice(0, 10)}`,
          campaignNo: `CMP-${year}-${String(soFar + 1).padStart(4, "0")}`,
          channel: "WHATSAPP",
          status: "SCHEDULED",
          scheduledAt: now,
          audience: { spocIds: accepted.map((a) => a.id) },
          skipAlreadyCampaigned: false,
          createdById: req.user.id,
          waProgrammeId: msg.id,
          waTemplateId: msg.template!.id,
          messages: { create: [{ stage: "FRESH", subject: null, body: msg.template!.body }] },
        },
        select: { id: true },
      });
      // queued now, so the contact's history and My Scheduled show it before n8n picks it up
      await tx.campaignRecipient.createMany({
        data: accepted.map((a) => ({ campaignId: c.id, spocId: a.id, clientId: a.clientId, stage: "FRESH" as const, phone: a.phone, status: "PENDING" as const })),
        skipDuplicates: true,
      });
      if (accepted.length <= 20)
        for (const a of accepted)
          await logClientActivity(tx, {
            clientId: a.clientId, spocId: a.id, actorId: req.user.id, type: "INTERACTION_LOGGED",
            summary: `WhatsApp queued to ${a.name}: ${msg.name}`,
            meta: { campaignId: c.id, programmeId: msg.id, channel: "WHATSAPP" },
          });
      return c.id;
    });
  }
  res.status(accepted.length ? 201 : 200).json({
    success: true,
    data: { campaignId, total: ids.length, accepted: accepted.length, refused },
  });
};

export const waQueueQuery = z.object({ days: z.coerce.number().int().min(1).max(90).default(7), userId: z.string().uuid().optional() });

/** CASPA "My Scheduled": my WhatsApp sends (or one person's, for a super admin), with where each stands */
export const waQueue = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof waQueueQuery>;
  const since = new Date(Date.now() - q.days * 86_400_000);
  const who = req.user.isSuperAdmin ? q.userId : req.user.id;
  const camps = await prisma.campaign.findMany({
    where: { channel: "WHATSAPP", waProgrammeId: { not: null }, createdAt: { gte: since }, ...(who && { createdById: who }) },
    select: {
      id: true, name: true, campaignNo: true, status: true, createdAt: true,
      createdBy: { select: { id: true, firstName: true, lastName: true } },
      waProgramme: { select: { name: true } },
      recipients: {
        select: {
          id: true, status: true, phone: true, sentAt: true, deliveredAt: true, repliedAt: true,
          spoc: { select: { id: true, firstName: true, lastName: true, designation: true, client: { select: { id: true, name: true } } } },
        },
        orderBy: { createdAt: "asc" },
      },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  res.json({ success: true, data: camps });
};
