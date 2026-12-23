// File: senderReport.controller.ts
// Path: src/controller/senderReport.controller.ts
//
// CASPA Sender Report (view_spoc_csr_dashboard.php b2ispoc_handleSenderReport L5087 / _list L5112):
// the mails behind the workspace filters, grouped by sender DOMAIN or sender EMAIL — total, campaigns,
// delivered, opened, clicked, bounced, dropped — and the mails behind any one number.
//
// A "mail" is CASPA's tbl_spoc_list_status row: one SPOC in one campaign, with its latest status
// (here: the latest-event stage of that SPOC's recipient rows). Mails with no sender are left out,
// as CASPA does. Own filters: sent between (India days), client category, exact designation.
// Non-admins: CASPA limits them to their own sender addresses (tbl_domain_data.owner); sift has no
// sender ownership yet (E5), so they get the campaigns they created.

import { Request, Response } from "express";
import { Prisma, RecipientStatus } from "@prisma/client";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";
import { listSpocsQuery, type ListSpocsQuery } from "@/validators/client.validators";

const METRICS = ["total", "delivered", "opened", "clicked", "bounced", "dropped"] as const;
type Metric = (typeof METRICS)[number];

const base = listSpocsQuery.omit({ sortBy: true, sortDir: true, page: true, limit: true });
export const senderReportQuery = base.extend({
  group: z.enum(["domain", "email"]).default("domain"),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  srCat: z.string().uuid().optional(),
  srDes: z.string().trim().max(300).optional(),
});
export const senderReportListQuery = senderReportQuery.extend({
  key: z.string().trim().max(300).default(""),
  metric: z.enum(METRICS).default("total"),
});
type Q = z.infer<typeof senderReportListQuery>;

// CASPA b2ispoc_senderStatusSql, on our statuses
const IS: Record<Exclude<Metric, "total">, RecipientStatus[]> = {
  delivered: ["DELIVERED", "OPENED", "CLICKED", "REPLIED"],
  opened: ["OPENED", "CLICKED", "REPLIED"],
  clicked: ["CLICKED"],
  bounced: ["BOUNCED"],
  dropped: ["FAILED", "UNSUBSCRIBED"],
};

const keyOf = (sender: string, group: "domain" | "email") => {
  const e = sender.trim().toLowerCase();
  return group === "email" ? e : (e.split("@")[1] ?? e);
};

/** one row per (campaign, SPOC): its latest-event stage, with a sender from any stage */
const mails = async (req: Request, q: Q) => {
  const spocs = await spocListWhere(req, { ...EMPTY_LIST_QUERY, ...q } as unknown as ListSpocsQuery);
  const wide = req.user.isSuperAdmin || !!req.permissions?.["outreach.read"];
  const where: Prisma.CampaignRecipientWhereInput = {
    campaign: { channel: "EMAIL", ...(!wide && { createdById: req.user.id }) },
    sentAt: {
      not: null,
      ...(q.from && { gte: new Date(`${q.from}T00:00:00+05:30`) }),
      ...(q.to && { lt: new Date(new Date(`${q.to}T00:00:00+05:30`).getTime() + 86_400_000) }),
    },
    spoc: {
      AND: [
        spocs,
        ...(q.srCat ? [{ client: { company: { categoryId: q.srCat } } }] : []),
        ...(q.srDes ? [{ designation: { equals: q.srDes, mode: "insensitive" as const } }] : []),
      ],
    },
  };
  const rows = await prisma.campaignRecipient.findMany({
    where,
    select: {
      campaignId: true, spocId: true, clientId: true, status: true, senderEmail: true, email: true,
      sentAt: true, lastEventAt: true, campaign: { select: { name: true } },
    },
    take: 200_000,
  });
  const pairs = new Map<string, (typeof rows)[number] & { sender: string | null }>();
  for (const r of rows) {
    const k = `${r.campaignId}|${r.spocId}`;
    const cur = pairs.get(k);
    const at = (r.lastEventAt ?? r.sentAt)?.getTime() ?? 0;
    const curAt = cur ? ((cur.lastEventAt ?? cur.sentAt)?.getTime() ?? 0) : -1;
    const sender = r.senderEmail ?? cur?.sender ?? null;
    if (!cur || at > curAt) pairs.set(k, { ...r, sender });
    else if (!cur.sender && r.senderEmail) cur.sender = r.senderEmail;
  }
  return [...pairs.values()].filter((m) => !!m.sender);
};

export const senderReport = async (req: Request, res: Response) => {
  const q = req.validatedQuery as Q;
  const list = await mails(req, q);
  const by = new Map<string, { k: string; total: number; campaigns: Set<string> } & Record<Exclude<Metric, "total">, number>>();
  for (const m of list) {
    const k = keyOf(m.sender!, q.group);
    const o = by.get(k) ?? { k, total: 0, campaigns: new Set(), delivered: 0, opened: 0, clicked: 0, bounced: 0, dropped: 0 };
    o.total++;
    o.campaigns.add(m.campaignId);
    for (const met of Object.keys(IS) as (keyof typeof IS)[]) if (IS[met].includes(m.status)) o[met]++;
    by.set(k, o);
  }
  const rows = [...by.values()]
    .map(({ campaigns, ...o }) => ({ ...o, campaigns: campaigns.size }))
    .sort((a, b) => b.total - a.total);
  res.json({
    success: true,
    data: {
      rows,
      group: q.group,
      campaignsTotal: new Set(list.map((m) => m.campaignId)).size,
      clientsTotal: new Set(list.map((m) => m.clientId)).size,
      spocsTotal: new Set(list.map((m) => m.spocId)).size,
    },
  });
};

export const senderReportList = async (req: Request, res: Response) => {
  const q = req.validatedQuery as Q;
  const key = q.key.trim().toLowerCase();
  const picked = (await mails(req, q))
    .filter((m) => !key || keyOf(m.sender!, q.group) === key)
    .filter((m) => q.metric === "total" || IS[q.metric].includes(m.status))
    .sort((a, b) => (b.sentAt?.getTime() ?? 0) - (a.sentAt?.getTime() ?? 0))
    .slice(0, 2000);
  const spocs = await prisma.clientSpoc.findMany({
    where: { id: { in: picked.map((m) => m.spocId) } },
    select: {
      id: true, firstName: true, lastName: true, designation: true, email: true,
      client: { select: { id: true, name: true, company: { select: { category: { select: { label: true } } } } } },
    },
  });
  const s = new Map(spocs.map((x) => [x.id, x]));
  res.json({
    success: true,
    data: picked.map((m) => {
      const x = s.get(m.spocId);
      return {
        spocId: m.spocId,
        name: x ? `${x.firstName} ${x.lastName ?? ""}`.trim() : "—",
        designation: x?.designation ?? null,
        client: x?.client ? { id: x.client.id, name: x.client.name } : null,
        category: x?.client.company?.category?.label ?? null,
        campaign: { id: m.campaignId, name: m.campaign.name },
        status: m.status,
        sentAt: m.sentAt,
        lastEventAt: m.lastEventAt,
        sender: m.sender,
        sentTo: m.email ?? x?.email ?? null,
      };
    }),
  });
};
