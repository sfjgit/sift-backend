// File: weeklyReview.controller.ts
// Path: src/controller/weeklyReview.controller.ts
//
// Weekly Plan & Review — CASPA meeting_review_form.php, cleaned up. One row per person, per
// business unit, per ISO week: what they DID this week and what they PLAN next week.
//
//   GET   /weekly-review?year=&week=            my reviews for a week (one per BU)
//   PUT   /weekly-review                        save one BU's (B2B: one service line's) review for a week
//   GET   /weekly-review/team?year=&week=       my team's reviews + the roll-up (leads)
//
// CASPA's day-of-week edit gates are dropped; instead a PAST week is read-only (you cannot
// rewrite history), and the current/future week is editable.

import { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { getReportingLineIds } from "@/services/scope.service";

const PERSON = { id: true, firstName: true, lastName: true } as const;

/**
 * CASPA keeps the review per calendar MONTH and per WEEK-OF-MONTH (W1..W6), not per ISO week.
 * The current period is this year, this month, and the week-of-month of today (ceil(day/7)).
 */
export function nowPeriod(d = new Date()): { year: number; month: number; week: number } {
  return { year: d.getFullYear(), month: d.getMonth() + 1, week: Math.ceil(d.getDate() / 7) };
}

/** is this period in the past? past periods are read-only — you don't rewrite a closed week */
function isPast(year: number, month: number, week: number) {
  const now = nowPeriod();
  if (year !== now.year) return year < now.year;
  if (month !== now.month) return month < now.month;
  return week < now.week;
}

export const periodQuery = z.object({
  year: z.coerce.number().int().min(2020).max(2100).optional(),
  month: z.coerce.number().int().min(1).max(12).optional(),
  week: z.coerce.number().int().min(1).max(6).optional(),
  userId: z.string().uuid().optional(),
});

const num = z.coerce.number().int().min(0).max(100000).default(0);
const money = z.coerce.number().min(0).max(1e14).default(0);
export const weeklyReviewBody = z.object({
  businessUnitId: z.string().uuid(),
  /** B2B is reviewed per service line (CSR / KaaS / TaaS); B2I and B2G have none */
  serviceLineId: z.string().uuid().nullable().optional(),
  year: z.coerce.number().int().min(2020).max(2100),
  month: z.coerce.number().int().min(1).max(12),
  week: z.coerce.number().int().min(1).max(6),
  virtualMeetings: num,
  inpersonMeetings: num,
  emailsPlanned: num,
  dataGrabbing: num,
  proposalSubmittedNo: num,
  proposalSubmittedRs: money,
  proposalClosedNo: num,
  proposalClosedRs: money,
  nextVirtualMeetings: num,
  nextInpersonMeetings: num,
  nextEmailsPlanned: num,
  nextDataGrabbing: num,
  nextProposalSubmitNo: num,
  nextProposalSubmitRs: money,
  nextProposalCloseNo: num,
  nextProposalCloseRs: money,
  serviceLineData: z.record(z.string(), z.any()).nullable().optional(),
  remarks: z.string().trim().max(5000).nullable().optional(),
  closingNotes: z.record(z.string(), z.any()).nullable().optional(),
  status: z.enum(["DRAFT", "SUBMITTED"]).default("DRAFT"),
});

const SELECT = {
  id: true, userId: true, businessUnitId: true, serviceLineId: true, year: true, month: true, week: true,
  virtualMeetings: true, inpersonMeetings: true, emailsPlanned: true, dataGrabbing: true,
  proposalSubmittedNo: true, proposalSubmittedRs: true, proposalClosedNo: true, proposalClosedRs: true,
  nextVirtualMeetings: true, nextInpersonMeetings: true, nextEmailsPlanned: true, nextDataGrabbing: true,
  nextProposalSubmitNo: true, nextProposalSubmitRs: true, nextProposalCloseNo: true, nextProposalCloseRs: true,
  serviceLineData: true, remarks: true, closingNotes: true, status: true, updatedAt: true,
  businessUnit: { select: { id: true, name: true, code: true } },
  serviceLine: { select: { id: true, name: true, code: true } },
  user: { select: PERSON },
} as const satisfies Prisma.WeeklyReviewSelect;

// ── GET /weekly-review — my reviews for a week (default: this week)
export const getMyWeek = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof periodQuery>;
  const now = nowPeriod();
  const year = q.year ?? now.year;
  const month = q.month ?? now.month;
  const week = q.week ?? now.week;
  const userId = q.userId && q.userId !== req.user.id ? q.userId : req.user.id;

  const rows = await prisma.weeklyReview.findMany({
    where: { userId, year, month, week },
    select: SELECT,
    orderBy: [{ businessUnit: { name: "asc" } }, { serviceLine: { name: "asc" } }],
  });
  res.json({ success: true, data: { year, month, week, readOnly: isPast(year, month, week), reviews: rows } });
};

// ── PUT /weekly-review — save one BU's review for a week
export const saveWeek = async (req: Request, res: Response) => {
  const b = req.validatedBody as z.infer<typeof weeklyReviewBody>;
  if (isPast(b.year, b.month, b.week))
    return res.status(409).json({ success: false, code: "WEEK_CLOSED", message: "That week is closed and cannot be edited." });

  const { businessUnitId, serviceLineId: slId, year, month, week, serviceLineData, closingNotes, remarks, status, ...metrics } = b;
  const serviceLineId = slId ?? null;
  const data = {
    ...metrics,
    remarks: remarks ?? null,
    serviceLineData: (serviceLineData ?? undefined) as Prisma.InputJsonValue,
    closingNotes: (closingNotes ?? undefined) as Prisma.InputJsonValue,
    status,
  };
  // one row per person · week · BU · service line. A null service line cannot be named in a Prisma compound-unique
  // lookup, so find it first, then update or create.
  const key = { tenantId: req.user.tenantId, userId: req.user.id, year, month, week, businessUnitId, serviceLineId };
  const found = await prisma.weeklyReview.findFirst({ where: key, select: { id: true } });
  const row = found
    ? await prisma.weeklyReview.update({ where: { id: found.id }, data, select: SELECT })
    : await prisma.weeklyReview.create({ data: { ...key, ...data }, select: SELECT });
  res.json({ success: true, data: row });
};

// ── PUT /weekly-review/consolidation — the week's narrative (CASPA Step 2)
// CASPA's "Overall Sales Discipline" (section A) + "Closing Questions" (section H) are a single
// per-WEEK write, not per-BU — so this stamps the same closingNotes onto every BU row the person
// already has for the week. Like CASPA, Step 1 (at least one BU) must exist first.
export const consolidationBody = z.object({
  year: z.coerce.number().int().min(2020).max(2100),
  month: z.coerce.number().int().min(1).max(12),
  week: z.coerce.number().int().min(1).max(6),
  closingNotes: z.record(z.string(), z.any()).nullable(),
});

export const saveConsolidation = async (req: Request, res: Response) => {
  const b = req.validatedBody as z.infer<typeof consolidationBody>;
  if (isPast(b.year, b.month, b.week))
    return res.status(409).json({ success: false, code: "WEEK_CLOSED", message: "That week is closed and cannot be edited." });

  const result = await prisma.weeklyReview.updateMany({
    where: { tenantId: req.user.tenantId, userId: req.user.id, year: b.year, month: b.month, week: b.week },
    data: {
      closingNotes: b.closingNotes === null ? Prisma.JsonNull : (b.closingNotes as Prisma.InputJsonValue),
    },
  });
  if (result.count === 0)
    return res.status(409).json({
      success: false,
      code: "NO_WEEK_ROWS",
      message: "Fill in at least one business unit for this week before saving the consolidation.",
    });
  res.json({ success: true, data: { count: result.count } });
};

// ── GET /weekly-review/team — my team's reviews for a week, with the roll-up
export const getTeamWeek = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof periodQuery>;
  const now = nowPeriod();
  const year = q.year ?? now.year;
  const month = q.month ?? now.month;
  const week = q.week ?? now.week;
  // a super-admin reviews everyone; a lead reviews their reporting line
  const team = req.user.isSuperAdmin ? null : [req.user.id, ...(await getReportingLineIds(req.user.id))];

  const rows = await prisma.weeklyReview.findMany({
    where: { tenantId: req.user.tenantId, ...(team ? { userId: { in: team } } : {}), year, month, week },
    select: SELECT,
    orderBy: [{ user: { firstName: "asc" } }, { businessUnit: { name: "asc" } }, { serviceLine: { name: "asc" } }],
  });

  // the team total — the numbers a lead reads at a glance
  const total = rows.reduce(
    (a, r) => ({
      virtualMeetings: a.virtualMeetings + r.virtualMeetings,
      inpersonMeetings: a.inpersonMeetings + r.inpersonMeetings,
      emailsPlanned: a.emailsPlanned + r.emailsPlanned,
      dataGrabbing: a.dataGrabbing + r.dataGrabbing,
      proposalSubmittedNo: a.proposalSubmittedNo + r.proposalSubmittedNo,
      proposalSubmittedRs: a.proposalSubmittedRs + Number(r.proposalSubmittedRs),
      proposalClosedNo: a.proposalClosedNo + r.proposalClosedNo,
      proposalClosedRs: a.proposalClosedRs + Number(r.proposalClosedRs),
    }),
    {
      virtualMeetings: 0, inpersonMeetings: 0, emailsPlanned: 0, dataGrabbing: 0,
      proposalSubmittedNo: 0, proposalSubmittedRs: 0, proposalClosedNo: 0, proposalClosedRs: 0,
    },
  );

  // who on the team has not filled it in yet (only meaningful for a defined team, not all-tenant)
  let missing: { id: string; firstName: string; lastName: string }[] = [];
  if (team) {
    const filed = new Set(rows.map((r) => r.userId));
    const members = await prisma.user.findMany({
      where: { id: { in: team }, isActive: true },
      select: PERSON,
    });
    missing = members.filter((m) => !filed.has(m.id));
  }

  res.json({ success: true, data: { year, month, week, reviews: rows, total, missing } });
};

// ── GET /weekly-review/periods — the (year, month) periods that have data, newest first.
// Lets the page open on a month that actually has reviews instead of an empty current week.
export const getPeriods = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof periodQuery>;
  const where: Prisma.WeeklyReviewWhereInput = { tenantId: req.user.tenantId };
  if (!req.user.isSuperAdmin) {
    const team = [req.user.id, ...(await getReportingLineIds(req.user.id))];
    where.userId = { in: team };
  } else if (q.userId) {
    where.userId = q.userId;
  }
  const rows = await prisma.weeklyReview.groupBy({
    by: ["year", "month"],
    where,
    _count: true,
    orderBy: [{ year: "desc" }, { month: "desc" }],
  });
  res.json({
    success: true,
    data: rows.map((r) => ({ year: r.year, month: r.month, count: r._count })),
  });
};
