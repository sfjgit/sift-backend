// File: campaignHistory.controller.ts
// Path: src/controller/campaignHistory.controller.ts
//
// CASPA 📜 Campaign History (view_spoc_csr_dashboard.php b2ispoc_handleCampaignHistory L4898):
// every email campaign, newest first — Date, Time, Category, Template, Type, Created By, Clients,
// SPOCs, Mails Sent, Pending — counted over the SPOCs the asker can see. Admins / outreach readers see
// every campaign, everyone else their own (CASPA: cl.created_by = me). The drill is the campaign
// detail pop-up (GET /campaigns/:id/detail).
//
// Date / time / category / template / type are CASPA's tbl_campaign_log values (Campaign.audience.caspa,
// scripts-tmp/migrateCaspaCampaignMeta.cjs); a sift-made campaign falls back to its own schedule + template.

import { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { spocScopeWhere } from "@/services/scope.service";

export const campaignHistoryQuery = z.object({
  q: z.string().trim().max(100).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

interface CaspaMeta {
  date?: string | null;
  time?: string | null;
  category?: string | null;
  templateName?: string | null;
  templateType?: string | null;
}

const istParts = (d: Date | null) => {
  if (!d) return { date: null, time: null };
  const x = new Date(d.getTime() + 5.5 * 3_600_000).toISOString();
  return { date: x.slice(0, 10), time: x.slice(11, 19) };
};

export const campaignHistory = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof campaignHistoryQuery>;
  const wide = req.user.isSuperAdmin || !!req.permissions?.["outreach.read"];
  const where: Prisma.CampaignWhereInput = {
    channel: "EMAIL",
    ...(!wide && { createdById: req.user.id }),
    ...(q.q && { name: { contains: q.q, mode: "insensitive" } }),
  };
  const camps = await prisma.campaign.findMany({
    where,
    select: {
      id: true, name: true, status: true, audience: true, scheduledAt: true, dispatchedAt: true, createdAt: true,
      template: { select: { name: true } },
      createdBy: { select: { firstName: true, lastName: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 2000,
  });

  // the asker's SPOCs only, as CASPA joins the roster scope
  const scope = await spocScopeWhere(req.user, req.scope!);
  const recips = await prisma.campaignRecipient.findMany({
    where: { campaignId: { in: camps.map((c) => c.id) }, spoc: scope },
    select: { campaignId: true, spocId: true, clientId: true, sentAt: true },
  });
  const agg = new Map<string, { spocs: Set<string>; clients: Set<string>; sentSpocs: Set<string>; mails: number }>();
  for (const r of recips) {
    const a = agg.get(r.campaignId) ?? { spocs: new Set(), clients: new Set(), sentSpocs: new Set(), mails: 0 };
    a.spocs.add(r.spocId);
    a.clients.add(r.clientId);
    if (r.sentAt) {
      a.sentSpocs.add(r.spocId);
      a.mails++;
    }
    agg.set(r.campaignId, a);
  }

  const rows = camps
    .map((c) => {
      const meta = ((c.audience as { caspa?: CaspaMeta } | null)?.caspa ?? {}) as CaspaMeta;
      const own = istParts(c.scheduledAt ?? c.dispatchedAt ?? c.createdAt);
      const a = agg.get(c.id);
      const spocs = a?.spocs.size ?? 0;
      const sent = a?.sentSpocs.size ?? 0;
      return {
        id: c.id,
        name: c.name,
        status: c.status,
        date: meta.date ?? own.date,
        time: meta.time ?? own.time,
        category: meta.category ?? null,
        template: meta.templateName ?? c.template?.name ?? null,
        type: meta.templateType ?? null,
        createdBy: `${c.createdBy.firstName} ${c.createdBy.lastName ?? ""}`.trim(),
        clients: a?.clients.size ?? 0,
        spocs,
        sent,
        mails: a?.mails ?? 0,
        pending: Math.max(0, spocs - sent),
      };
    })
    // CASPA joins the roster: a campaign with none of your SPOCs is not in your history
    .filter((r) => r.spocs > 0)
    .filter((r) => (!q.from || (r.date ?? "") >= q.from) && (!q.to || (r.date ?? "") <= q.to))
    .sort((a, b) => `${b.date ?? ""} ${b.time ?? ""}`.localeCompare(`${a.date ?? ""} ${a.time ?? ""}`));

  res.json({ success: true, data: rows });
};
