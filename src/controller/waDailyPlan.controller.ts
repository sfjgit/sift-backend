// File: waDailyPlan.controller.ts
// Path: src/controller/waDailyPlan.controller.ts
//
// 🔁 Daily plans of WA Create Campaign (CASPA plan_create / plan_list / plan_set, 23 Dec 2026):
//   POST  /wa-campaigns/plans        the ticked SPOCs, or every contact of the filters (?<the list's own query>, all: true);
//                                    dry: true = only count them per list, for the question before saving
//   GET   /wa-campaigns/plans        my plans with their progress per list
//   GET   /wa-campaigns/plans/:id    the batches made and the contacts behind each number
//   PATCH /wa-campaigns/plans/:id    pause / resume / stop, or a new number per day
// The batches themselves: services/waDailyPlan.service.

import { randomUUID } from "node:crypto";
import { Request, Response } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { ApiError, notFound } from "@/utils/httpError";
import { WA_CAMP_MAX, userNames } from "@/controller/waCampaign.controller";
import { waMoreBody, waPlanIds } from "@/controller/waStatus.controller";
import { offeredWaMessages } from "@/controller/whatsapp.controller";
import { checkPlanContacts, dayStr, istDay, listName, PLAN_AHEAD_DAYS, runPlanSafe } from "@/services/waDailyPlan.service";

const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick the date.");
const PER_DAY = z.number().int().min(1, "Per day: a number from 1 to 5,000.").max(WA_CAMP_MAX, "Per day: a number from 1 to 5,000.");
const SHOWN = 1000;

export const waPlanBody = z
  .object({
    spocIds: z.array(z.string().uuid()).max(WA_CAMP_MAX).optional(),
    all: z.boolean().default(false),
    more: waMoreBody.optional(),
    programmeId: z.string().uuid(),
    perDay: PER_DAY,
    from: DAY,
    to: DAY.nullable().default(null),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Pick the time."),
    skipGot: z.boolean().default(true),
    stopWhenDone: z.boolean().default(true),
    dry: z.boolean().default(false),
  })
  .strict();

const asDate = (s: string) => {
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || dayStr(d) !== s) throw ApiError(400, "Bad date.", "BAD_TIME");
  return d;
};

export const createWaPlan = async (req: Request, res: Response) => {
  const b = req.validatedBody as z.infer<typeof waPlanBody>;
  const { id: uid, tenantId } = req.user;
  const from = asDate(b.from);
  const to = b.to ? asDate(b.to) : null;
  if (from < istDay(PLAN_AHEAD_DAYS)) throw ApiError(400, "Start at least 2 days ahead - the approvers need the time.", "TOO_SOON");
  if (to && to < from) throw ApiError(400, "The To date must be on or after the From date.", "BAD_TIME");
  const msg = (await offeredWaMessages(tenantId)).find((m) => m.id === b.programmeId);
  if (!msg) throw ApiError(409, "That message is not available any more. Choose it again.", "MESSAGE_GONE");

  const ids = b.all ? await waPlanIds(req, b.more) : [...new Set(b.spocIds ?? [])];
  if (!ids.length) throw ApiError(400, b.all ? "No contact matches the filters." : "No contact selected.", "NOTHING_LEFT");
  const { ok, out } = await checkPlanContacts(req, ids, b.programmeId, b.skipGot);
  if (!ok.length) throw ApiError(400, "None of these contacts can get this message.", "NOTHING_LEFT");

  const per = new Map<string, number>();
  for (const o of ok) per.set(o.line, (per.get(o.line) ?? 0) + 1);
  const why = new Map<string, number>();
  for (const o of out) why.set(o.text, (why.get(o.text) ?? 0) + 1);
  const data = {
    contacts: ok.length,
    lists: [...per].sort((x, y) => x[0].localeCompare(y[0])).map(([line, n]) => ({ name: listName(line), n })),
    leftOut: [...why].map(([text, n]) => ({ text, n })),
    firstBatchFor: b.from,
  };
  if (b.dry) return void res.json({ success: true, data: { ...data, id: null, made: 0 } });

  const id = randomUUID();
  await prisma.$transaction(
    async (tx) => {
      await tx.waDailyPlan.create({
        data: {
          id, tenantId, createdById: uid, programmeId: b.programmeId, perDay: b.perDay, fromDate: from, toDate: to, time: b.time,
          skipGot: b.skipGot, stopWhenDone: b.stopWhenDone,
        },
      });
      for (let i = 0; i < ok.length; i += 5000)
        await tx.waDailyPlanContact.createMany({ data: ok.slice(i, i + 5000).map((o, k) => ({ planId: id, spocId: o.id, line: o.line, pos: i + k })) });
    },
    { timeout: 120_000, maxWait: 20_000 },
  );
  // starts in 2 days: its first batch is due now
  const made = await runPlanSafe(id);
  res.status(201).json({ success: true, data: { ...data, id, made } });
};

export const listWaPlans = async (req: Request, res: Response) => {
  const mine = { tenantId: req.user.tenantId, createdById: req.user.id };
  const sel = { include: { programme: { select: { name: true } } }, orderBy: { createdAt: "desc" as const } };
  const [open, ended] = await Promise.all([
    prisma.waDailyPlan.findMany({ where: { ...mine, status: { in: ["active", "paused"] } }, ...sel, take: 100 }),
    prisma.waDailyPlan.findMany({ where: { ...mine, status: { in: ["done", "stopped"] } }, ...sel, take: 10 }),
  ]);
  const plans = [...open, ...ended];
  const groups = plans.length
    ? await prisma.waDailyPlanContact.groupBy({
        by: ["planId", "line"],
        where: { planId: { in: plans.map((p) => p.id) } },
        _count: { _all: true, campaignId: true, leftOut: true },
        orderBy: [{ planId: "asc" }, { line: "asc" }],
      })
    : [];
  res.json({
    success: true,
    data: plans.map((p) => {
      const g = groups.filter((x) => x.planId === p.id);
      const sum = (k: "_all" | "campaignId" | "leftOut") => g.reduce((n, x) => n + x._count[k], 0);
      return {
        id: p.id, message: p.programme.name, perDay: p.perDay, from: dayStr(p.fromDate), to: p.toDate ? dayStr(p.toDate) : null, time: p.time,
        status: p.status, note: p.note, lastFor: p.lastFor ? dayStr(p.lastFor) : null, stopWhenDone: p.stopWhenDone, createdAt: p.createdAt,
        total: sum("_all"), planned: sum("campaignId"), leftOut: sum("leftOut"),
        lists: g.map((x) => ({ line: x.line, name: listName(x.line), total: x._count._all, planned: x._count.campaignId })),
      };
    }),
  });
};

const ownPlan = async (req: Request) => {
  const { id } = req.validatedParams as { id: string };
  const p = await prisma.waDailyPlan.findFirst({ where: { id, tenantId: req.user.tenantId, createdById: req.user.id } });
  if (!p) throw notFound("Daily plan");
  return p;
};

export const waPlanQuery = z.object({ show: z.enum(["all", "planned", "waiting", "left"]).default("all"), line: z.string().max(200).optional() });

export const getWaPlan = async (req: Request, res: Response) => {
  const p = await ownPlan(req);
  const q = req.validatedQuery as z.infer<typeof waPlanQuery>;
  const where: Prisma.WaDailyPlanContactWhereInput = {
    planId: p.id,
    ...(q.line !== undefined && { line: q.line }),
    ...(q.show === "planned" && { campaignId: { not: null } }),
    ...(q.show === "left" && { leftOut: { not: null } }),
    ...(q.show === "waiting" && { campaignId: null, leftOut: null }),
  };
  const [total, contacts, batches] = await Promise.all([
    prisma.waDailyPlanContact.count({ where }),
    prisma.waDailyPlanContact.findMany({
      where, orderBy: { pos: "asc" }, take: SHOWN,
      select: {
        spocId: true, line: true, campaignId: true, day: true, leftOut: true,
        spoc: { select: { firstName: true, lastName: true, designation: true, clientId: true, client: { select: { name: true } } } },
      },
    }),
    prisma.waCampaignApproval.findMany({
      where: { planId: p.id }, orderBy: [{ scheduledAt: "desc" }, { createdAt: "desc" }],
      select: {
        id: true, campaignId: true, scheduledAt: true, spocCount: true, status: true, l1UserId: true, l1Status: true, l2UserId: true,
        campaign: { select: { campaignNo: true, name: true, dispatchedAt: true } },
      },
    }),
  ]);
  const names = await userNames(batches.flatMap((x) => [x.l1UserId, x.l2UserId]));
  const no = new Map(batches.map((x) => [x.campaignId, x.campaign.campaignNo ?? x.campaign.name]));
  res.json({
    success: true,
    data: {
      total, shown: contacts.length,
      batches: batches.map((x) => ({
        id: x.id, campaignId: x.campaignId, name: x.campaign.campaignNo ?? x.campaign.name, scheduledAt: x.scheduledAt, contacts: x.spocCount,
        status: x.status, sentAt: x.campaign.dispatchedAt,
        waitingFor: x.status !== "pending" ? null : names.get((x.l1Status === "pending" ? x.l1UserId : x.l2UserId) ?? "") ?? "—",
        title: x.campaign.name,
      })),
      contacts: contacts.map((c) => ({
        spocId: c.spocId, clientId: c.spoc.clientId, client: c.spoc.client.name, name: [c.spoc.firstName, c.spoc.lastName].filter(Boolean).join(" "),
        designation: c.spoc.designation ?? "", list: listName(c.line), day: c.day ? dayStr(c.day) : null,
        campaign: c.campaignId ? (no.get(c.campaignId) ?? "—") : null, leftOut: c.leftOut,
      })),
    },
  });
};

export const waPlanSetBody = z
  .object({ status: z.enum(["active", "paused", "stopped"]).optional(), perDay: PER_DAY.optional() })
  .strict()
  .refine((b) => (b.status === undefined) !== (b.perDay === undefined), "Nothing to change.");

export const setWaPlan = async (req: Request, res: Response) => {
  const p = await ownPlan(req);
  const b = req.validatedBody as z.infer<typeof waPlanSetBody>;
  if (p.status !== "active" && p.status !== "paused") throw ApiError(409, "This plan has ended.", "PLAN_ENDED");
  await prisma.waDailyPlan.update({ where: { id: p.id }, data: { ...(b.perDay && { perDay: b.perDay }), ...(b.status && { status: b.status, note: null }) } });
  if (b.status === "active") await runPlanSafe(p.id); // the days up to 2 days ahead are due at once
  const now = await prisma.waDailyPlan.findUnique({ where: { id: p.id }, select: { status: true, note: true } });
  res.json({ success: true, data: now });
};
