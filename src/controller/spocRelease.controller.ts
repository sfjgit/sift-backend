// File: spocRelease.controller.ts
// Path: src/controller/spocRelease.controller.ts
//
// SPOC release / takeover requests — CASPA approve_spocs.php. A handler asks to give up a SPOC
// (RELEASE) or to claim someone else's (TAKEOVER); a lead decides. On approve the handler
// changes and the move is written to the SPOC's assignment history, exactly like a manual
// reassign — so Assignments → History shows it alongside the rest.
//
//   POST /spocs/:id/release-request      { kind, reason }     raise
//   GET  /spoc-releases?box=&status=                           the queue
//   POST /spoc-releases/:id/decide       { decision, note }    approve / reject (a lead)
//   POST /spoc-releases/:id/cancel                             the requester withdraws

import { Request, Response } from "express";
import { z } from "zod";
import { Prisma, SpocReleaseKind, SpocReleaseStatus } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { ApiError, notFound } from "@/utils/httpError";
import { getReportingLineIds, spocScopeWhere } from "@/services/scope.service";
import { logClientActivity } from "@/services/clientActivity.service";

const PERSON = { id: true, firstName: true, lastName: true } as const;
const nameOf = (p: { firstName: string; lastName: string | null }) =>
  [p.firstName, p.lastName].filter(Boolean).join(" ");

export const releaseRequestBody = z.object({
  kind: z.nativeEnum(SpocReleaseKind),
  reason: z.string().trim().min(1).max(1000),
});

// ── POST /spocs/:id/release-request
export const raiseRelease = async (req: Request, res: Response) => {
  const { id } = req.validatedParams as { id: string };
  const b = req.validatedBody as z.infer<typeof releaseRequestBody>;

  const spoc = await prisma.clientSpoc.findFirst({
    where: { id, ...(await spocScopeWhere(req.user, req.scope!)) },
    select: { id: true, handlerId: true, firstName: true, lastName: true, clientId: true, isActive: true },
  });
  if (!spoc) throw notFound("SPOC");
  if (!spoc.isActive) throw ApiError(400, "That SPOC is inactive", "SPOC_INACTIVE");

  if (b.kind === "RELEASE" && spoc.handlerId !== req.user.id)
    throw ApiError(400, "You can only release a SPOC you own", "NOT_OWNER");
  if (b.kind === "TAKEOVER" && spoc.handlerId === req.user.id)
    throw ApiError(400, "You already own this SPOC", "ALREADY_OWNER");

  const dupe = await prisma.spocReleaseRequest.findFirst({
    where: { spocId: id, status: "PENDING" },
    select: { id: true },
  });
  if (dupe) throw ApiError(409, "There is already a pending request on this SPOC", "PENDING_EXISTS");

  const row = await prisma.spocReleaseRequest.create({
    data: {
      tenantId: req.user.tenantId,
      spocId: id,
      kind: b.kind,
      reason: b.reason,
      requestedById: req.user.id,
      currentOwnerId: spoc.handlerId,
    },
    select: { id: true },
  });
  res.status(201).json({ success: true, data: row });
};

const SELECT = {
  id: true,
  kind: true,
  reason: true,
  status: true,
  decisionNote: true,
  decidedAt: true,
  createdAt: true,
  requestedBy: { select: PERSON },
  currentOwner: { select: PERSON },
  decidedBy: { select: PERSON },
  spoc: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      designation: true,
      source: { select: { label: true } },
      client: { select: { id: true, name: true } },
    },
  },
} as const satisfies Prisma.SpocReleaseRequestSelect;

export const releaseListQuery = z.object({
  box: z.enum(["to_decide", "mine", "all"]).default("to_decide"),
  status: z.nativeEnum(SpocReleaseStatus).optional(),
});

/** who a lead may decide for: themselves + everyone reporting to them */
const canDecide = (req: Request) => !!req.permissions?.["clients.assign"] || req.user.isSuperAdmin;

// ── GET /spoc-releases
export const listReleases = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof releaseListQuery>;
  const team = [req.user.id, ...(await getReportingLineIds(req.user.id))];

  const where: Prisma.SpocReleaseRequestWhereInput = {
    ...(q.status && { status: q.status }),
    ...(q.box === "mine" && { requestedById: req.user.id }),
    // "to decide" — requests from my team (or anyone, for a super admin) waiting on a call
    ...(q.box === "to_decide" && {
      status: q.status ?? "PENDING",
      ...(req.user.isSuperAdmin ? {} : { currentOwnerId: { in: team } }),
    }),
  };
  const rows = await prisma.spocReleaseRequest.findMany({
    where,
    select: SELECT,
    orderBy: { createdAt: "desc" },
    take: 300,
  });
  res.json({ success: true, data: rows });
};

export const decideBody = z.object({
  decision: z.enum(["APPROVED", "REJECTED"]),
  note: z.string().trim().max(1000).optional(),
});

// ── POST /spoc-releases/:id/decide — a lead approves or rejects
export const decideRelease = async (req: Request, res: Response) => {
  if (!canDecide(req)) throw ApiError(403, "Only a lead can decide release requests", "FORBIDDEN");
  const { id } = req.validatedParams as { id: string };
  const b = req.validatedBody as z.infer<typeof decideBody>;

  const reqRow = await prisma.spocReleaseRequest.findUnique({
    where: { id },
    select: {
      id: true, kind: true, status: true, spocId: true, requestedById: true, currentOwnerId: true,
      spoc: { select: { handlerId: true, firstName: true, lastName: true, clientId: true } },
    },
  });
  if (!reqRow) throw notFound("Request");
  if (reqRow.status !== "PENDING") throw ApiError(409, "That request is already decided", "NOT_PENDING");

  const now = new Date();
  const name = nameOf(reqRow.spoc);

  await prisma.$transaction(async (tx) => {
    await tx.spocReleaseRequest.update({
      where: { id },
      data: { status: b.decision, decidedById: req.user.id, decidedAt: now, decisionNote: b.note ?? null },
    });

    if (b.decision === "APPROVED") {
      // RELEASE → the deciding lead takes it (and redistributes via Assignments);
      // TAKEOVER → the requester takes it. Either way the handler changes + history is written.
      const newOwner = reqRow.kind === "RELEASE" ? req.user.id : reqRow.requestedById;
      if (reqRow.spoc.handlerId !== newOwner) {
        await tx.clientSpocAssignment.updateMany({
          where: { spocId: reqRow.spocId, endedAt: null },
          data: { endedAt: now },
        });
        await tx.clientSpocAssignment.create({
          data: {
            spocId: reqRow.spocId,
            assignedToId: newOwner,
            assignedById: req.user.id,
            reason: reqRow.kind === "RELEASE" ? "Released by owner" : "Takeover approved",
          },
        });
        await tx.clientSpoc.update({ where: { id: reqRow.spocId }, data: { handlerId: newOwner } });
      }
    }

    await logClientActivity(tx, {
      clientId: reqRow.spoc.clientId,
      spocId: reqRow.spocId,
      actorId: req.user.id,
      type: "SPOC_REASSIGNED",
      summary:
        b.decision === "APPROVED"
          ? `${reqRow.kind === "RELEASE" ? "Release" : "Takeover"} approved for ${name}`
          : `${reqRow.kind === "RELEASE" ? "Release" : "Takeover"} request rejected for ${name}`,
    });
  });
  res.json({ success: true });
};

// ── POST /spoc-releases/:id/cancel — the requester withdraws
export const cancelRelease = async (req: Request, res: Response) => {
  const { id } = req.validatedParams as { id: string };
  const row = await prisma.spocReleaseRequest.findUnique({
    where: { id },
    select: { id: true, status: true, requestedById: true },
  });
  if (!row) throw notFound("Request");
  if (row.requestedById !== req.user.id && !req.user.isSuperAdmin)
    throw ApiError(403, "Only the person who raised it can cancel it", "FORBIDDEN");
  if (row.status !== "PENDING") throw ApiError(409, "That request is already decided", "NOT_PENDING");
  await prisma.spocReleaseRequest.update({ where: { id }, data: { status: "CANCELLED" } });
  res.json({ success: true });
};
