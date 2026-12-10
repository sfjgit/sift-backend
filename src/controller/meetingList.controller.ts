// File: meetingList.controller.ts
// Path: src/controller/meetingList.controller.ts
//
// Meetings across every client the user may see — the web's Meetings page (list, calendar and
// what needs approving). One MEETING WorkTask + its MeetingDetail is one row.
//
//   GET /meetings           list + filters + paging  (the calendar asks for a date range)
//   GET /meetings/stats     the counts and money on top of the page
//
// Scope is the client scope, the same as the clients list, plus the SPOC rule: work tagged to
// someone else's SPOC stays with them.

import { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { clientScopeWhere, getReportingLineIds, spocTaggedVisibleTo } from "@/services/scope.service";
import { pageMeta, toSkipTake } from "@/utils/pagination";

const PERSON = { id: true, firstName: true, lastName: true } as const;

const ROW_SELECT = {
  id: true,
  title: true,
  notes: true,
  dueAt: true,
  status: true,
  closeNote: true,
  closedAt: true,
  createdAt: true,
  updatedAt: true,
  assignee: { select: PERSON },
  createdBy: { select: PERSON },
  spoc: { select: { ...PERSON, designation: true, email: true, phone: true } },
  client: {
    select: {
      id: true,
      name: true,
      entityType: true,
      businessUnit: { select: { id: true, name: true, code: true } },
    },
  },
  meeting: {
    select: {
      id: true,
      mode: true,
      link: true,
      meetingStatus: true,
      approvalStatus: true,
      approvedAt: true,
      approvedBy: { select: PERSON },
      categoryId: true,
      categoryRef: { select: { id: true, code: true, label: true } },
      proposalStatus: true,
      proposalAmountRs: true,
      proposalDate: true,
      revenueAmountRs: true,
      attendeeCount: true,
      salesUser: { select: PERSON },
      visitAt: true,
      visitAddress: true,
      _count: { select: { files: true } },
    },
  },
} as const satisfies Prisma.WorkTaskSelect;

export const meetingListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(500).default(50),
  search: z.string().trim().max(200).optional(),
  /** whose meetings — mine, my team's, or everyone I may see */
  owner: z.enum(["me", "team", "all"]).default("all"),
  /** the calendar asks for one month at a time */
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  /** upcoming = not held yet and not in the past; needs-approval = waiting on the lead */
  bucket: z.enum(["upcoming", "past", "needs_approval", "all"]).default("all"),
  clientId: z.string().uuid().optional(),
  spocId: z.string().uuid().optional(),
  assigneeId: z.string().uuid().optional(),
  businessUnitId: z.string().uuid().optional(),
  categoryId: z.string().uuid().optional(),
  meetingStatus: z.string().trim().max(50).optional(),
  approvalStatus: z.enum(["PENDING", "APPROVED", "REJECTED"]).optional(),
  mode: z.enum(["virtual", "offline"]).optional(),
  sortBy: z.enum(["dueAt", "createdAt", "updatedAt", "client"]).default("dueAt"),
  sortDir: z.enum(["asc", "desc"]).default("asc"),
});
export type MeetingListQuery = z.infer<typeof meetingListQuery>;

/**
 * Every filter on the list, as one Prisma where.
 * The conditions go in an AND array on purpose: `search`, the bucket and the client filters
 * each want their own `OR` / `client` key, and spreading them into one object would make the
 * last one silently win.
 */
async function meetingWhere(req: Request, q: MeetingListQuery): Promise<Prisma.WorkTaskWhereInput> {
  const now = new Date();
  const owners =
    q.owner === "me"
      ? [req.user.id]
      : q.owner === "team"
        ? await getReportingLineIds(req.user.id)
        : null;
  const scope = await clientScopeWhere(req.user, req.scope!);
  const and: Prisma.WorkTaskWhereInput[] = [];

  if (q.search)
    and.push({
      OR: [
        { title: { contains: q.search, mode: "insensitive" } },
        { client: { name: { contains: q.search, mode: "insensitive" } } },
        { spoc: { firstName: { contains: q.search, mode: "insensitive" } } },
        { spoc: { lastName: { contains: q.search, mode: "insensitive" } } },
      ],
    });

  // the page's tabs
  if (q.bucket === "upcoming")
    and.push({ status: { not: "DONE" }, OR: [{ dueAt: { gte: now } }, { dueAt: null }] });
  if (q.bucket === "past") and.push({ OR: [{ status: "DONE" }, { dueAt: { lt: now } }] });
  if (q.bucket === "needs_approval") and.push({ meeting: { approvalStatus: "PENDING" } });

  const detail = {
    ...(q.meetingStatus && { meetingStatus: q.meetingStatus }),
    ...(q.approvalStatus && { approvalStatus: q.approvalStatus }),
    ...(q.mode && { mode: q.mode }),
    ...(q.categoryId && { categoryId: q.categoryId }),
  };
  if (Object.keys(detail).length) and.push({ meeting: detail });

  return {
    kind: "MEETING",
    client: {
      deletedAt: null,
      ...scope,
      ...(q.businessUnitId && { businessUnitId: q.businessUnitId }),
    },
    ...(await spocTaggedVisibleTo(req.user.id)),
    ...(owners && { assigneeId: { in: owners } }),
    ...(q.assigneeId && { assigneeId: q.assigneeId }),
    ...(q.clientId && { clientId: q.clientId }),
    ...(q.spocId && { spocId: q.spocId }),
    ...((q.from || q.to) && {
      dueAt: { ...(q.from && { gte: q.from }), ...(q.to && { lt: q.to }) },
    }),
    ...(and.length && { AND: and }),
  };
}

// ── GET /meetings
export const listMeetings = async (req: Request, res: Response) => {
  const q = req.validatedQuery as MeetingListQuery;
  const where = await meetingWhere(req, q);
  const orderBy: Prisma.WorkTaskOrderByWithRelationInput[] =
    q.sortBy === "client"
      ? [{ client: { name: q.sortDir } }, { dueAt: "asc" }]
      : q.sortBy === "dueAt"
        ? [{ dueAt: { sort: q.sortDir, nulls: "last" } }, { createdAt: "desc" }]
        : [{ [q.sortBy]: q.sortDir }];

  const [total, rows] = await Promise.all([
    prisma.workTask.count({ where }),
    prisma.workTask.findMany({ where, select: ROW_SELECT, orderBy, ...toSkipTake(q) }),
  ]);
  res.json({ success: true, data: rows, meta: pageMeta(total, q.page, q.limit) });
};

// ── GET /meetings/stats — the band on top of the page (same filters, no paging)
export const meetingStats = async (req: Request, res: Response) => {
  const q = req.validatedQuery as MeetingListQuery;
  const base = await meetingWhere(req, { ...q, bucket: "all" });
  const now = new Date();
  const weekEnd = new Date(now);
  weekEnd.setDate(weekEnd.getDate() + 7);

  const [upcoming, thisWeek, held, needsApproval, money] = await Promise.all([
    prisma.workTask.count({ where: { ...base, status: { not: "DONE" }, dueAt: { gte: now } } }),
    prisma.workTask.count({ where: { ...base, status: { not: "DONE" }, dueAt: { gte: now, lt: weekEnd } } }),
    prisma.workTask.count({ where: { ...base, status: "DONE" } }),
    prisma.workTask.count({ where: { ...base, meeting: { approvalStatus: "PENDING" } } }),
    prisma.meetingDetail.aggregate({
      where: { task: base },
      _sum: { revenueAmountRs: true, proposalAmountRs: true },
    }),
  ]);

  res.json({
    success: true,
    data: {
      upcoming,
      thisWeek,
      held,
      needsApproval,
      // only countable because revenue stopped being free text (10 Dec 2026)
      revenueRs: money._sum.revenueAmountRs?.toString() ?? "0",
      proposalRs: money._sum.proposalAmountRs?.toString() ?? "0",
    },
  });
};
