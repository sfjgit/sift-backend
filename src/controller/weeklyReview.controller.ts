// File: weeklyReview.controller.ts
// Path: src/controller/weeklyReview.controller.ts
//
// Weekly Plan & Review — CASPA meeting_review_form.php, cleaned up. One row per person, per
// business unit, per ISO week: what they DID this week and what they PLAN next week.
//
//   GET   /weekly-review?year=&week=            my reviews for a week (one per BU)
//   PUT   /weekly-review                        save one BU's review for a week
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

/** the ISO week + year for a date (Mon-based, matches how the business counts weeks) */
export function isoWeek(d = new Date()): { year: number; week: number } {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return { year: t.getUTCFullYear(), week };
}

/** is this week in the past? past weeks are read-only — you don't rewrite a closed week */
function isPast(year: number, week: number) {
  const now = isoWeek();
  return year < now.year || (year === now.year && week < now.week);
}

export const periodQuery = z.object({
  year: z.coerce.number().int().min(2020).max(2100).optional(),
  week: z.coerce.number().int().min(1).max(53).optional(),
  userId: z.string().uuid().optional(),
});

const num = z.coerce.number().int().min(0).max(100000).default(0);
const money = z.coerce.number().min(0).max(1e14).default(0);
export const weeklyReviewBody = z.object({
  businessUnitId: z.string().uuid(),
  year: z.coerce.number().int().min(2020).max(2100),
  week: z.coerce.number().int().min(1).max(53),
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
  id: true, userId: true, businessUnitId: true, year: true, week: true,
  virtualMeetings: true, inpersonMeetings: true, emailsPlanned: true, dataGrabbing: true,
  proposalSubmittedNo: true, proposalSubmittedRs: true, proposalClosedNo: true, proposalClosedRs: true,
  nextVirtualMeetings: true, nextInpersonMeetings: true, nextEmailsPlanned: true, nextDataGrabbing: true,
  nextProposalSubmitNo: true, nextProposalSubmitRs: true, nextProposalCloseNo: true, nextProposalCloseRs: true,
  serviceLineData: true, remarks: true, closingNotes: true, status: true, updatedAt: true,
  businessUnit: { select: { id: true, name: true, code: true } },
  user: { select: PERSON },
} as const satisfies Prisma.WeeklyReviewSelect;

// ── GET /weekly-review — my reviews for a week (default: this week)
export const getMyWeek = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof periodQuery>;
  const now = isoWeek();
  const year = q.year ?? now.year;
  const week = q.week ?? now.week;
  const userId = q.userId && q.userId !== req.user.id ? q.userId : req.user.id;

  const rows = await prisma.weeklyReview.findMany({
    where: { userId, year, week },
    select: SELECT,
    orderBy: { businessUnit: { name: "asc" } },
  });
  res.json({ success: true, data: { year, week, readOnly: isPast(year, week), reviews: rows } });
};

// ── PUT /weekly-review — save one BU's review for a week
export const saveWeek = async (req: Request, res: Response) => {
  const b = req.validatedBody as z.infer<typeof weeklyReviewBody>;
  if (isPast(b.year, b.week))
    return res.status(409).json({ success: false, code: "WEEK_CLOSED", message: "That week is closed and cannot be edited." });

  const { businessUnitId, year, week, serviceLineData, closingNotes, remarks, status, ...metrics } = b;
  const data = {
    ...metrics,
    remarks: remarks ?? null,
    serviceLineData: (serviceLineData ?? undefined) as Prisma.InputJsonValue,
    closingNotes: (closingNotes ?? undefined) as Prisma.InputJsonValue,
    status,
  };
  const row = await prisma.weeklyReview.upsert({
    where: {
      tenantId_userId_year_week_businessUnitId: {
        tenantId: req.user.tenantId,
        userId: req.user.id,
        year,
        week,
        businessUnitId,
      },
    },
    create: { tenantId: req.user.tenantId, userId: req.user.id, businessUnitId, year, week, ...data },
    update: data,
    select: SELECT,
  });
  res.json({ success: true, data: row });
};

// ── PUT /weekly-review/consolidation — the week's narrative (CASPA Step 2)
// CASPA's "Overall Sales Discipline" (section A) + "Closing Questions" (section H) are a single
// per-WEEK write, not per-BU — so this stamps the same closingNotes onto every BU row the person
// already has for the week. Like CASPA, Step 1 (at least one BU) must exist first.
export const consolidationBody = z.object({
  year: z.coerce.number().int().min(2020).max(2100),
  week: z.coerce.number().int().min(1).max(53),
  closingNotes: z.record(z.string(), z.any()).nullable(),
});

export const saveConsolidation = async (req: Request, res: Response) => {
  const b = req.validatedBody as z.infer<typeof consolidationBody>;
  if (isPast(b.year, b.week))
    return res.status(409).json({ success: false, code: "WEEK_CLOSED", message: "That week is closed and cannot be edited." });

  const result = await prisma.weeklyReview.updateMany({
    where: { tenantId: req.user.tenantId, userId: req.user.id, year: b.year, week: b.week },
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
  const now = isoWeek();
  const year = q.year ?? now.year;
  const week = q.week ?? now.week;
  const team = [req.user.id, ...(await getReportingLineIds(req.user.id))];

  const rows = await prisma.weeklyReview.findMany({
    where: { userId: { in: team }, year, week },
    select: SELECT,
    orderBy: [{ user: { firstName: "asc" } }, { businessUnit: { name: "asc" } }],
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

  // who on the team has not filled it in yet
  const filed = new Set(rows.map((r) => r.userId));
  const members = await prisma.user.findMany({
    where: { id: { in: team }, isActive: true },
    select: PERSON,
  });
  const missing = members.filter((m) => !filed.has(m.id));

  res.json({ success: true, data: { year, week, reviews: rows, total, missing } });
};
