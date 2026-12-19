// File: spocWhatsApp.controller.ts
// Path: src/controller/spocWhatsApp.controller.ts
//
// The workspace's WhatsApp side, read only (CASPA view_spoc_csr_dashboard.php):
//
//   GET /spocs/wa-messages   the "Message" choices of the WhatsApp filter (api=wa_msgnames): every
//                            message sent to SPOCs you can see, newest first, with its send count
//   GET /spocs/wa-summary    the bar above the table (api=wa_report&summary=1): sent / delivered /
//                            read / replied / not delivered / waiting for the SPOCs the list shows
//
// A "message" is the CASPA programme the campaign sent (Campaign.waProgrammeId); a campaign with no
// programme is its own message ("c:<campaign id>").

import { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { spocScopeWhere } from "@/services/scope.service";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";
import { listSpocsQuery, type ListSpocsQuery } from "@/validators/client.validators";

export const waSummaryQuery = listSpocsQuery.omit({ sortBy: true, sortDir: true, page: true, limit: true });

const SENT: Prisma.CampaignRecipientWhereInput = { sentAt: { not: null }, campaign: { channel: "WHATSAPP" } };

export const waMessages = async (req: Request, res: Response) => {
  const scope = await spocScopeWhere(req.user, req.scope!);
  const rows = await prisma.campaignRecipient.groupBy({
    by: ["campaignId"],
    where: { ...SENT, status: { not: "FAILED" }, spoc: scope },
    _count: { _all: true },
    _max: { sentAt: true },
  });
  const camps = await prisma.campaign.findMany({
    where: { id: { in: rows.map((r) => r.campaignId) } },
    select: { id: true, name: true, waProgramme: { select: { id: true, name: true } } },
  });
  const byId = new Map(camps.map((c) => [c.id, c]));
  const out = new Map<string, { key: string; name: string; sent: number; last: Date | null }>();
  for (const r of rows) {
    const c = byId.get(r.campaignId);
    if (!c) continue;
    const key = c.waProgramme ? c.waProgramme.id : `c:${c.id}`;
    const name = c.waProgramme?.name ?? c.name;
    const o = out.get(key) ?? { key, name, sent: 0, last: null };
    o.sent += r._count._all;
    const at = r._max.sentAt;
    if (at && (!o.last || at > o.last)) o.last = at;
    out.set(key, o);
  }
  const data = [...out.values()].sort((a, b) => (b.last?.getTime() ?? 0) - (a.last?.getTime() ?? 0));
  res.json({ success: true, data });
};

/** CASPA: admins see everyone's messages, everyone else their own */
const sentByWhere = (req: Request): Prisma.CampaignWhereInput =>
  req.user.isSuperAdmin || req.permissions?.["outreach.read"] ? {} : { createdById: req.user.id };

export const waSummary = async (req: Request, res: Response) => {
  const q = req.validatedQuery as ListSpocsQuery;
  const spocs = await spocListWhere(req, { ...EMPTY_LIST_QUERY, ...q } as ListSpocsQuery);
  const mine = sentByWhere(req);
  const rows = await prisma.campaignRecipient.findMany({
    where: { sentAt: { not: null }, campaign: { channel: "WHATSAPP", ...mine }, spoc: spocs },
    select: { spocId: true, status: true, deliveredAt: true, openedAt: true, repliedAt: true },
    take: 100_000,
  });
  const t = { messages: rows.length, contacts: 0, delivered: 0, read: 0, replied: 0, failed: 0, pending: 0 };
  const who = new Set<string>();
  for (const r of rows) {
    who.add(r.spocId);
    if (r.status === "FAILED") {
      t.failed++;
      continue;
    }
    const replied = !!r.repliedAt;
    const read = replied || !!r.openedAt;
    if (read || r.deliveredAt) t.delivered++;
    else t.pending++; // sent, no delivery report yet
    if (read) t.read++;
    if (replied) t.replied++;
  }
  t.contacts = who.size;
  res.json({ success: true, data: { totals: t, by: Object.keys(mine).length ? "mine" : "all" } });
};
