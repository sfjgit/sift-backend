// File: deliveryTracking.controller.ts
// Path: src/controller/deliveryTracking.controller.ts
//
// Delivery / Recruitment tracking — CASPA delivery_tracking_report.php. Per person, per ISO week,
// the PLANNED vs ACHIEVED counts along the hiring pipeline. Two faces, like CASPA:
//
//   GET   /delivery-tracking         the report — records (paged) + roll-up totals & variance
//   PUT   /delivery-tracking         the form — upsert one person's row for a week
//   DELETE /delivery-tracking/:id    remove a row (the person who filed it, or a manager)
//
// Scope: you always see/▲edit your own; a manager (clients.assign) sees/edits their reporting line.

import { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { getReportingLineIds } from "@/services/scope.service";
import { getUserPermissionMap } from "@/services/permission.service";

/** the six pipeline stages, in the order CASPA shows them */
export const STAGES = [
  "profileSourcing",
  "clientSelection",
  "clientSubmission",
  "ndaReleased",
  "candidateReachouts",
  "closures",
] as const;

const PERSON = { id: true, firstName: true, lastName: true } as const;

const num = z.coerce.number().int().min(0).max(100_000_000).default(0);

const stageShape = STAGES.reduce<Record<string, typeof num>>((a, s) => {
  a[`${s}Planned`] = num;
  a[`${s}Achieved`] = num;
  return a;
}, {});

export const reportQuery = z.object({
  userId: z.string().uuid().optional(),
  year: z.coerce.number().int().min(2020).max(2100).optional(),
  month: z.coerce.number().int().min(1).max(12).optional(),
  week: z.coerce.number().int().min(1).max(53).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(500).default(50),
});

export const trackingBody = z.object({
  userId: z.string().uuid().optional(), // the subject; defaults to the caller
  year: z.coerce.number().int().min(2020).max(2100),
  month: z.coerce.number().int().min(1).max(12),
  week: z.coerce.number().int().min(1).max(53),
  ...stageShape,
  crmUpdated: z.coerce.boolean().default(false),
  remarks: z.string().trim().max(5000).nullable().optional(),
});

const SELECT = {
  id: true,
  userId: true,
  year: true,
  month: true,
  week: true,
  crmUpdated: true,
  remarks: true,
  updatedAt: true,
  user: { select: PERSON },
  createdBy: { select: PERSON },
  ...STAGES.reduce<Record<string, true>>((a, s) => {
    a[`${s}Planned`] = true;
    a[`${s}Achieved`] = true;
    return a;
  }, {}),
} satisfies Prisma.DeliveryTrackingSelect;

/**
 * The users the caller may see/▲touch. A super-admin sees everyone (null = no restriction); a
 * manager sees self + their reporting line; everyone else sees only themselves.
 */
async function visibleUserIds(req: Request): Promise<string[] | null> {
  if (req.user.isSuperAdmin) return null;
  const ids = [req.user.id];
  const perms = await getUserPermissionMap(req.user);
  if (perms["clients.assign"]) {
    ids.push(...(await getReportingLineIds(req.user.id)));
  }
  return Array.from(new Set(ids));
}

// ── GET /delivery-tracking — the report
export const getReport = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof reportQuery>;
  const scope = await visibleUserIds(req);

  const where: Prisma.DeliveryTrackingWhereInput = {
    tenantId: req.user.tenantId,
    ...(scope === null
      ? q.userId ? { userId: q.userId } : {}
      : { userId: q.userId && scope.includes(q.userId) ? q.userId : { in: scope } }),
    ...(q.year ? { year: q.year } : {}),
    ...(q.month ? { month: q.month } : {}),
    ...(q.week ? { week: q.week } : {}),
  };

  // totals over the WHOLE filtered set (not just the page) — "all stats must come properly"
  const sumFields = STAGES.flatMap((s) => [`${s}Planned`, `${s}Achieved`]);
  const [count, agg, records] = await Promise.all([
    prisma.deliveryTracking.count({ where }),
    prisma.deliveryTracking.aggregate({
      where,
      _sum: Object.fromEntries(sumFields.map((f) => [f, true])) as Prisma.DeliveryTrackingSumAggregateInputType,
    }),
    prisma.deliveryTracking.findMany({
      where,
      select: SELECT,
      orderBy: [{ year: "desc" }, { week: "desc" }, { user: { firstName: "asc" } }],
      skip: (q.page - 1) * q.limit,
      take: q.limit,
    }),
  ]);

  // shape the roll-up the stat cards read: per stage { planned, achieved, variance }
  const totals = STAGES.map((s) => {
    const planned = Number(agg._sum[`${s}Planned` as keyof typeof agg._sum] ?? 0);
    const achieved = Number(agg._sum[`${s}Achieved` as keyof typeof agg._sum] ?? 0);
    return { stage: s, planned, achieved, variance: achieved - planned };
  });

  res.json({
    success: true,
    data: { records, totals, count, page: q.page, limit: q.limit },
  });
};

// ── PUT /delivery-tracking — the form (upsert one person's week)
export const saveTracking = async (req: Request, res: Response) => {
  const b = req.validatedBody as z.infer<typeof trackingBody>;
  const subject = b.userId ?? req.user.id;

  // you may file for yourself, or (as a manager) for someone in your reporting line
  const scope = await visibleUserIds(req);
  if (scope !== null && !scope.includes(subject))
    return res.status(403).json({ success: false, message: "You cannot file for that user." });

  const { userId: _u, year, month, week, remarks, crmUpdated, ...stages } = b;
  const data = { ...stages, crmUpdated, remarks: remarks ?? null };

  const row = await prisma.deliveryTracking.upsert({
    where: { tenantId_userId_year_month_week: { tenantId: req.user.tenantId, userId: subject, year, month, week } },
    create: { tenantId: req.user.tenantId, userId: subject, createdById: req.user.id, year, month, week, ...data },
    update: { month, createdById: req.user.id, ...data },
    select: SELECT,
  });
  res.json({ success: true, data: row });
};

// ── DELETE /delivery-tracking/:id
export const deleteTracking = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const row = await prisma.deliveryTracking.findFirst({
    where: { id, tenantId: req.user.tenantId },
    select: { id: true, userId: true },
  });
  if (!row) return res.status(404).json({ success: false, message: "Not found." });

  const scope = await visibleUserIds(req);
  if (scope !== null && !scope.includes(row.userId))
    return res.status(403).json({ success: false, message: "You cannot delete that row." });

  await prisma.deliveryTracking.delete({ where: { id } });
  res.json({ success: true });
};
