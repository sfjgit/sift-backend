// File: clientReach.controller.ts
// Path: src/controller/clientReach.controller.ts
//
// The pop-ups behind a client's counts on the dashboard (CASPA client_spocs, client_campaigns, client_wa).
// Each reads the same people as the number that opens it (clientSummary.controller):
//   GET /spocs/client-summary/spocs?clientId=…   the client's SPOCs inside the dashboard's filters
//   GET /clients/:id/campaign-report             every e-mail campaign on the client, sent or still planned;
//                                                ?reach=sent: e-mail and WhatsApp, only what went out (the roster's
//                                                "Client Campaigns" column)
//   POST /spocs/client-campaign-counts           that column's number for people who see only some SPOCs of a client
//   GET /spocs/:id/history-head                  who the SPOC is and its client, above the e-mail history
//   GET /clients/:id/whatsapp                    every WhatsApp message sent to the client's SPOCs

import type { Request, Response } from "express";
import { z } from "zod";
import { CampaignStage, type Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { notFound } from "@/utils/httpError";
import { SPOC_ROW_SELECT, toSpocRow } from "@/controller/coverage.controller";
import { EMPTY_LIST_QUERY, spocListWhere, toSpocResponse } from "@/controller/spoc.controller";
import { spocScopeWhere } from "@/services/scope.service";
import { listSpocsQuery, type ListSpocsQuery } from "@/validators/client.validators";

export const clientSummarySpocsQuery = listSpocsQuery
  .omit({ sortBy: true, sortDir: true, page: true, limit: true })
  .extend({ clientId: z.string().uuid() });

/** every SPOC of one client in the slice (the largest client has about 1,300); the tabs and the search are the screen's */
export const clientSummarySpocs = async (req: Request, res: Response) => {
  const { clientId, ...slice } = req.validatedQuery as z.infer<typeof clientSummarySpocsQuery>;
  const where = await spocListWhere(req, { ...EMPTY_LIST_QUERY, ...slice } as unknown as ListSpocsQuery);
  const rows = await prisma.clientSpoc.findMany({
    where: { AND: [where, { clientId }] },
    select: SPOC_ROW_SELECT,
    orderBy: [{ firstName: "asc" }, { id: "asc" }],
  });
  const perms = req.permissions ?? {};
  // whether a contact exists stays visible, as in the counts, even when the contact itself is hidden
  res.json({ success: true, data: rows.map((r) => ({ ...toSpocRow(r, perms), hasEmail: !!r.email, hasMobile: !!r.phone })) });
};

/** the SPOCs of the client whose campaigns count for this person — the rule of the Client Summary's own counts */
const countedSpocs = async (req: Request, clientId: string): Promise<Prisma.ClientSpocWhereInput> => {
  const own = { clientId, tenantId: req.user.tenantId };
  return req.scope === "ALL" ? own : { AND: [await spocListWhere(req, EMPTY_LIST_QUERY), own] };
};

const fullName = (s: { firstName: string; lastName: string | null }) => `${s.firstName} ${s.lastName ?? ""}`.trim();
const later = (a: Date | null, b: Date | null) => (!a ? b : !b || a > b ? a : b);
const STAGES = Object.values(CampaignStage); // FRESH, FU1 … FU5

export const campaignCountsBody = z.object({ clientIds: z.array(z.string().uuid()).min(1).max(200) });

/** clientId → campaigns that reached the client's SPOCs this person may see: as many as ?reach=sent lists */
export const clientCampaignCounts = async (req: Request, res: Response) => {
  const { clientIds } = req.validatedBody as z.infer<typeof campaignCountsBody>;
  const own = { clientId: { in: clientIds }, tenantId: req.user.tenantId };
  const rows = await prisma.campaignRecipient.findMany({
    where: { sentAt: { not: null }, spoc: req.scope === "ALL" ? own : { AND: [await spocListWhere(req, EMPTY_LIST_QUERY), own] } },
    select: { campaignId: true, spoc: { select: { clientId: true } } },
  });
  const by = new Map<string, Set<string>>(clientIds.map((id) => [id, new Set()]));
  for (const r of rows) by.get(r.spoc.clientId)?.add(r.campaignId);
  res.json({ success: true, data: Object.fromEntries([...by].map(([id, s]) => [id, s.size])) });
};

export const campaignReportQuery = z.object({ reach: z.enum(["email", "sent"]).default("email") });

export const clientCampaignReport = async (req: Request, res: Response) => {
  const clientId = String(req.params.id);
  const { reach } = req.validatedQuery as z.infer<typeof campaignReportQuery>;
  const where = await countedSpocs(req, clientId);
  const [client, spocs, rows] = await Promise.all([
    prisma.client.findFirst({
      where: { id: clientId, tenantId: req.user.tenantId },
      select: { name: true, company: { select: { category: { select: { label: true } } } }, csr: { select: { latestSpentRs: true } } },
    }),
    prisma.clientSpoc.findMany({
      where,
      select: {
        id: true, firstName: true, lastName: true, designation: true, email: true, phone: true,
        businessUnit: { select: { name: true } }, serviceLine: { select: { name: true } },
      },
    }),
    prisma.campaignRecipient.findMany({
      where: { spoc: where, ...(reach === "sent" ? { sentAt: { not: null } } : { campaign: { channel: "EMAIL" } }) },
      select: { spocId: true, stage: true, status: true, sentAt: true, senderEmail: true, campaign: { select: { id: true, name: true, channel: true } } },
    }),
  ]);
  if (!client) throw notFound("Client");
  const names = new Map(spocs.map((s) => [s.id, fullName(s)]));

  const blank = () => STAGES.map(() => ({ n: 0, last: null as Date | null }));
  const camps = new Map<string, {
    id: string; name: string; channel: string; spocs: Set<string>; mails: number; stages: ReturnType<typeof blank>;
    statuses: Record<string, number>; senders: Set<string>; first: Date | null; last: Date | null;
  }>();
  const per = new Map<string, { camps: Set<string>; mails: number; stages: ReturnType<typeof blank>; last: Date | null }>();
  for (const r of rows) {
    const c = camps.get(r.campaign.id) ?? { ...r.campaign, spocs: new Set<string>(), mails: 0, stages: blank(), statuses: {}, senders: new Set<string>(), first: null, last: null };
    const p = per.get(r.spocId) ?? { camps: new Set<string>(), mails: 0, stages: blank(), last: null };
    camps.set(c.id, c);
    per.set(r.spocId, p);
    c.spocs.add(r.spocId);
    p.camps.add(c.id);
    c.statuses[r.status] = (c.statuses[r.status] ?? 0) + 1;
    if (r.senderEmail) c.senders.add(r.senderEmail);
    if (!r.sentAt) continue; // planned: the campaign is listed, the mail is not counted as sent
    const k = STAGES.indexOf(r.stage);
    for (const x of [c, p]) {
      x.mails++;
      x.stages[k]!.n++;
      x.stages[k]!.last = later(x.stages[k]!.last, r.sentAt);
      x.last = later(x.last, r.sentAt);
    }
    if (!c.first || r.sentAt < c.first) c.first = r.sentAt;
  }
  const newest = (a: { last: Date | null; name: string }, b: { last: Date | null; name: string }) =>
    +(b.last ?? 0) - +(a.last ?? 0) || a.name.localeCompare(b.name);
  const perms = req.permissions ?? {};
  res.json({
    success: true,
    data: {
      client: {
        name: client.name,
        category: client.company?.category?.label ?? null,
        csrSpentRs: !perms["client_financials.read"] || client.csr?.latestSpentRs == null ? null : Number(client.csr.latestSpentRs),
      },
      campaigns: [...camps.values()]
        .map((c) => ({ ...c, spocs: [...c.spocs].map((id) => names.get(id) ?? "—"), senders: [...c.senders], stages: c.stages.map((x) => x.n) }))
        .sort(newest),
      spocs: spocs
        .map((raw) => {
          const s = toSpocResponse(raw, perms);
          const p = per.get(s.id);
          return {
            id: s.id, name: fullName(s), designation: s.designation, email: s.email, bu: s.businessUnit.name, sl: s.serviceLine.name,
            campaigns: [...(p?.camps ?? [])], mails: p?.mails ?? 0, stages: p?.stages ?? blank(), last: p?.last ?? null,
          };
        })
        .sort((a, b) => b.campaigns.length - a.campaigns.length || newest(a, b)),
    },
  });
};

export const clientWhatsapp = async (req: Request, res: Response) => {
  const clientId = String(req.params.id);
  const rows = await prisma.campaignRecipient.findMany({
    where: { spoc: await countedSpocs(req, clientId), campaign: { channel: "WHATSAPP" }, sentAt: { not: null } },
    select: {
      id: true, status: true, phone: true, sentAt: true, deliveredAt: true, openedAt: true,
      spoc: {
        select: {
          id: true, firstName: true, lastName: true, designation: true, phone: true, email: true,
          businessUnit: { select: { name: true } }, serviceLine: { select: { name: true } },
          client: { select: { company: { select: { category: { select: { label: true } } } } } },
        },
      },
      campaign: { select: { id: true, name: true, waProgramme: { select: { name: true } } } },
    },
    orderBy: [{ sentAt: "desc" }, { id: "asc" }],
  });
  const perms = req.permissions ?? {};
  res.json({
    success: true,
    data: rows.map((r) => {
      const s = toSpocResponse(r.spoc, perms);
      return {
        id: r.id, status: r.status, sentAt: r.sentAt, deliveredAt: r.deliveredAt, readAt: r.openedAt,
        // the number it went to; hidden from the same people as the SPOC's own
        phone: s.phone === null && r.spoc.phone ? null : (r.phone ?? s.phone),
        spoc: { id: s.id, name: fullName(s), designation: s.designation, bu: s.businessUnit.name, sl: s.serviceLine.name },
        category: s.client.company?.category?.label ?? null,
        template: r.campaign.waProgramme?.name ?? null,
        campaign: { id: r.campaign.id, name: r.campaign.name },
      };
    }),
  });
};

/** the line and the client strip above a SPOC's e-mail history (CASPA emailHistOverlay) */
export const spocHistoryHead = async (req: Request, res: Response) => {
  const raw = await prisma.clientSpoc.findFirst({
    where: { AND: [{ id: String(req.params.id) }, await spocScopeWhere(req.user, req.scope!)] },
    select: {
      id: true, firstName: true, lastName: true, designation: true, email: true, phone: true,
      client: {
        select: {
          id: true, name: true,
          company: { select: { industry: { select: { label: true } }, category: { select: { label: true } } } },
          csr: { select: { caspaCsrCategory: true, latestSpentRs: true, latestFy: true } },
        },
      },
    },
  });
  if (!raw) throw notFound("SPOC");
  const perms = req.permissions ?? {};
  const s = toSpocResponse(raw, perms);
  const csr = s.client.csr;
  const money = !!perms["client_financials.read"];
  res.json({
    success: true,
    data: {
      id: s.id, name: fullName(s), designation: s.designation, email: s.email, phone: s.phone,
      client: {
        id: s.client.id, name: s.client.name,
        industry: s.client.company?.industry?.label ?? null, category: s.client.company?.category?.label ?? null, csrCategory: csr?.caspaCsrCategory ?? null,
        /** left out for people who may not see client figures */
        ...(money && { csrSpentRs: csr?.latestSpentRs == null ? null : Number(csr.latestSpentRs), csrFy: csr?.latestFy ?? null }),
      },
    },
  });
};
