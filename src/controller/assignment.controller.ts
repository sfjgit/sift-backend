// File: assignment.controller.ts
// Path: src/controller/assignment.controller.ts
//
// ASSIGNMENTS — who works which client, and who owns which SPOC. Rebuilt from CASPA's
// client_assignment_report.php, and its words are kept: "Assigned Clients", "Assigned SPOCs",
// "Unassigned Clients", "Unassigned SPOCs", "History", "Assign Sales", "Key Account".
//
// This is NOT the handover flow and must not become it:
//   • an ASSIGNMENT is a state you edit — who is on this client today.
//   • a HANDOVER is an event you record — everything one person held moved to another,
//     because they left. That already exists (Handover / HandoverItem, /admin/handovers).
// CASPA ran them together; keeping them apart is why the same assignment code serves every
// business unit here instead of being copied per vertical.
//
//   GET  /assignments?tab=clients|spocs|unassigned|unassigned_spocs|history
//   POST /assignments/transfer     one client (and its SPOCs) to one person — CASPA's
//                                  "Transfer Client + SPOCs", which moves both at once
//
// The other three actions already had endpoints and are reused rather than rewritten:
//   Assign Client / Remove Assignment → POST /clients/assign (mode add | remove)
//   Reassign SPOC Owner              → PATCH /spocs/bulk-assign

import { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { ApiError } from "@/utils/httpError";
import { clientScopeWhere, getReportingLineIds, spocScopeWhere } from "@/services/scope.service";
import { pageMeta, toSkipTake } from "@/utils/pagination";
import { logClientActivity } from "@/services/clientActivity.service";

const PERSON = { id: true, firstName: true, lastName: true } as const;

export const assignmentQuery = z.object({
  tab: z.enum(["clients", "spocs", "unassigned", "unassigned_spocs", "history"]).default("clients"),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  search: z.string().trim().max(200).optional(),
  /** whose book — CASPA scoped this to self + direct reports unless you were one of four ids */
  owner: z.enum(["me", "team", "all"]).default("all"),
  businessUnitId: z.string().uuid().optional(),
  serviceLineId: z.string().uuid().optional(),
  userId: z.string().uuid().optional(),
  state: z.string().trim().max(100).optional(),
});
export type AssignmentQuery = z.infer<typeof assignmentQuery>;

const ownerIds = async (req: Request, owner: AssignmentQuery["owner"]) =>
  owner === "me"
    ? [req.user.id]
    : owner === "team"
      ? [req.user.id, ...(await getReportingLineIds(req.user.id))]
      : null;

/** KaaS / TaaS / CSR counts per client — CASPA's three count pills on every client row */
async function spocCountsByLine(clientIds: string[]) {
  const out = new Map<string, Record<string, number>>();
  if (!clientIds.length) return out;
  const rows = await prisma.clientSpoc.groupBy({
    by: ["clientId", "serviceLineId"],
    where: { clientId: { in: clientIds }, isActive: true },
    _count: { _all: true },
  });
  const lines = await prisma.serviceLine.findMany({ select: { id: true, code: true, name: true } });
  for (const r of rows) {
    const line = lines.find((l) => l.id === r.serviceLineId);
    const key = line?.code ?? line?.name ?? "OTHER";
    const bucket = out.get(r.clientId) ?? {};
    bucket[key] = (bucket[key] ?? 0) + r._count._all;
    out.set(r.clientId, bucket);
  }
  return out;
}

const clientWhere = async (req: Request, q: AssignmentQuery, assigned: boolean): Promise<Prisma.ClientWhereInput> => {
  const owners = await ownerIds(req, q.owner);
  return {
    deletedAt: null,
    ...(await clientScopeWhere(req.user, req.scope!)),
    ...(q.businessUnitId && { businessUnitId: q.businessUnitId }),
    ...(q.serviceLineId && { serviceLines: { some: { serviceLineId: q.serviceLineId } } }),
    ...(q.state && { locations: { some: { state: { equals: q.state, mode: "insensitive" } } } }),
    ...(q.search && { name: { contains: q.search, mode: "insensitive" } }),
    // "assigned" = somebody is on it right now (an assignment that has not ended)
    assignments: assigned
      ? { some: { endedAt: null, ...(q.userId ? { userId: q.userId } : owners ? { userId: { in: owners } } : {}) } }
      : { none: { endedAt: null } },
  };
};

// ── the client tabs: Assigned Clients / Unassigned Clients
async function clientRows(req: Request, q: AssignmentQuery, assigned: boolean, res: Response) {
  const where = await clientWhere(req, q, assigned);
  const [total, rows] = await Promise.all([
    prisma.client.count({ where }),
    prisma.client.findMany({
      where,
      select: {
        id: true,
        name: true,
        legacyCaspaId: true,
        entityType: true,
        businessUnit: { select: { id: true, name: true, code: true } },
        company: { select: { category: { select: { id: true, label: true } } } },
        locations: {
          where: { isPrimary: true },
          select: { state: true, city: true, pincode: true },
          take: 1,
        },
        keyAccounts: { select: { user: { select: PERSON } } },
        assignments: {
          where: { endedAt: null },
          select: { assignedAt: true, user: { select: PERSON } },
          orderBy: { assignedAt: "asc" },
        },
        _count: { select: { spocs: { where: { isActive: true } } } },
      },
      orderBy: { name: "asc" },
      ...toSkipTake(q),
    }),
  ]);

  const counts = await spocCountsByLine(rows.map((r) => r.id));
  res.json({
    success: true,
    data: rows.map((c) => ({
      id: c.id,
      legacyId: c.legacyCaspaId,
      name: c.name,
      entityType: c.entityType,
      businessUnit: c.businessUnit,
      category: c.company?.category ?? null,
      state: c.locations[0]?.state ?? null,
      pincode: c.locations[0]?.pincode ?? null,
      keyAccount: c.keyAccounts.map((k) => k.user),
      // CASPA's "Assign Sales" — the people on the client right now
      assignSales: c.assignments.map((a) => a.user),
      assignedAt: c.assignments[0]?.assignedAt ?? null,
      spocs: c._count.spocs,
      byServiceLine: counts.get(c.id) ?? {},
    })),
    meta: pageMeta(total, q.page, q.limit),
  });
}

// ── the SPOC tabs: Assigned SPOCs / Unassigned SPOCs
async function spocRows(req: Request, q: AssignmentQuery, assigned: boolean, res: Response) {
  const owners = await ownerIds(req, q.owner);
  const where: Prisma.ClientSpocWhereInput = {
    ...(await spocScopeWhere(req.user, req.scope!)),
    isActive: true,
    client: { deletedAt: null },
    ...(q.businessUnitId && { businessUnitId: q.businessUnitId }),
    ...(q.serviceLineId && { serviceLineId: q.serviceLineId }),
    ...(q.search && {
      OR: [
        { firstName: { contains: q.search, mode: "insensitive" } },
        { lastName: { contains: q.search, mode: "insensitive" } },
        { email: { contains: q.search, mode: "insensitive" } },
        { client: { name: { contains: q.search, mode: "insensitive" } } },
      ],
    }),
    // Every SPOC here has a handler — the column cannot be empty, unlike CASPA's spoc_by.
    // So "Unassigned SPOCs" means the one thing it can mean in this schema: their owner is
    // no longer an active user, so in practice nobody is working them.
    ...(assigned
      ? { handler: { isActive: true }, ...(q.userId ? { handlerId: q.userId } : owners ? { handlerId: { in: owners } } : {}) }
      : { handler: { isActive: false } }),
  };

  const [total, rows] = await Promise.all([
    prisma.clientSpoc.count({ where }),
    prisma.clientSpoc.findMany({
      where,
      select: {
        id: true,
        legacyCaspaId: true,
        firstName: true,
        lastName: true,
        designation: true,
        email: true,
        phone: true,
        isPrimary: true,
        handler: { select: { ...PERSON, isActive: true } },
        keyAccountUser: { select: PERSON },
        salesStatus: { select: { id: true, label: true } },
        businessUnit: { select: { id: true, name: true, code: true } },
        serviceLine: { select: { id: true, name: true, code: true } },
        client: {
          select: {
            id: true,
            name: true,
            legacyCaspaId: true,
            company: { select: { category: { select: { id: true, label: true } } } },
          },
        },
      },
      orderBy: [{ firstName: "asc" }],
      ...toSkipTake(q),
    }),
  ]);

  res.json({
    success: true,
    data: rows.map((s) => ({
      id: s.id,
      legacyId: s.legacyCaspaId,
      firstName: s.firstName,
      lastName: s.lastName,
      designation: s.designation,
      email: s.email,
      phone: s.phone,
      isPrimary: s.isPrimary,
      owner: s.handler,
      keyAccount: s.keyAccountUser,
      salesStatus: s.salesStatus,
      businessUnit: s.businessUnit,
      serviceLine: s.serviceLine,
      client: { id: s.client.id, name: s.client.name, legacyId: s.client.legacyCaspaId },
      category: s.client.company?.category ?? null,
    })),
    meta: pageMeta(total, q.page, q.limit),
  });
}

// ── History
//
// CASPA kept two ownership logs for this. We do not need them: ClientAssignment and
// ClientSpocAssignment already keep every row that ever existed, with who did it and when it
// ended, so the history IS the data rather than a second copy of it that can disagree.
async function historyRows(req: Request, q: AssignmentQuery, res: Response) {
  const owners = await ownerIds(req, q.owner);
  const scope = await clientScopeWhere(req.user, req.scope!);
  const take = Math.min(q.limit * q.page, 500);

  const [clientMoves, spocMoves] = await Promise.all([
    prisma.clientAssignment.findMany({
      where: {
        client: { deletedAt: null, ...scope },
        ...(q.userId ? { userId: q.userId } : owners ? { userId: { in: owners } } : {}),
        ...(q.search && { client: { name: { contains: q.search, mode: "insensitive" }, deletedAt: null, ...scope } }),
      },
      select: {
        id: true,
        assignedAt: true,
        endedAt: true,
        note: true,
        user: { select: PERSON },
        assignedBy: { select: PERSON },
        client: { select: { id: true, name: true } },
      },
      orderBy: { assignedAt: "desc" },
      take,
    }),
    prisma.clientSpocAssignment.findMany({
      where: { spoc: { client: { deletedAt: null, ...scope } } },
      select: {
        id: true,
        assignedAt: true,
        endedAt: true,
        // the SPOC table calls it `reason` and the client one `note` — same column, same use
        reason: true,
        assignedTo: { select: PERSON },
        assignedBy: { select: PERSON },
        spoc: { select: { id: true, firstName: true, lastName: true, client: { select: { id: true, name: true } } } },
      },
      orderBy: { assignedAt: "desc" },
      take,
    }),
  ]);

  type Row = {
    when: Date;
    kind: "Client" | "SPOC";
    client: { id: string; name: string } | null;
    spoc: { id: string; name: string } | null;
    what: string;
    field: string;
    previous: string;
    next: string;
    by: { id: string; firstName: string; lastName: string | null } | null;
    note: string | null;
  };
  const name = (p: { firstName: string; lastName: string | null } | null) =>
    p ? [p.firstName, p.lastName].filter(Boolean).join(" ") : "";

  const rows: Row[] = [
    ...clientMoves.map((a) => ({
      when: a.endedAt ?? a.assignedAt,
      kind: "Client" as const,
      client: a.client,
      spoc: null,
      what: a.endedAt ? "Assignment removed" : "Client assigned",
      field: "Assign Sales",
      previous: a.endedAt ? name(a.user) : "",
      next: a.endedAt ? "" : name(a.user),
      by: a.assignedBy,
      note: a.note,
    })),
    ...spocMoves.map((a) => ({
      when: a.endedAt ?? a.assignedAt,
      kind: "SPOC" as const,
      client: a.spoc.client,
      spoc: { id: a.spoc.id, name: [a.spoc.firstName, a.spoc.lastName].filter(Boolean).join(" ") },
      what: a.endedAt ? "SPOC owner removed" : "SPOC reassigned",
      field: "SPOC owner",
      previous: a.endedAt ? name(a.assignedTo) : "",
      next: a.endedAt ? "" : name(a.assignedTo),
      by: a.assignedBy,
      note: a.reason,
    })),
  ].sort((x, y) => y.when.getTime() - x.when.getTime());

  const { skip, take: pageTake } = toSkipTake(q);
  res.json({
    success: true,
    data: rows.slice(skip, skip + pageTake),
    meta: pageMeta(rows.length, q.page, q.limit),
  });
}

export const listAssignments = async (req: Request, res: Response) => {
  const q = req.validatedQuery as AssignmentQuery;
  if (q.tab === "clients") return clientRows(req, q, true, res);
  if (q.tab === "unassigned") return clientRows(req, q, false, res);
  if (q.tab === "spocs") return spocRows(req, q, true, res);
  if (q.tab === "unassigned_spocs") return spocRows(req, q, false, res);
  return historyRows(req, q, res);
};

// ── POST /assignments/transfer — CASPA's "Transfer Client + SPOCs"
//
// The one action here that was not already an endpoint. It moves a client AND the SPOCs at it
// to one person in a single transaction, because doing it as two steps is how a client ends up
// with a new owner whose SPOCs still belong to whoever left.
//
// This is still an assignment, not a handover: it is "these clients now belong to X", chosen
// client by client. Moving everything one leaver held is /handovers, which keeps its own record
// so it can be reversed.
export const transferBody = z.object({
  clientIds: z.array(z.string().uuid()).min(1).max(200),
  toUserId: z.string().uuid(),
  /** also move the SPOCs at those clients to them (CASPA always did; here it is a choice) */
  withSpocs: z.boolean().default(true),
  note: z.string().trim().max(500).optional(),
});

export const transferAssignments = async (req: Request, res: Response) => {
  const body = req.validatedBody as z.infer<typeof transferBody>;

  const to = await prisma.user.findFirst({
    where: { id: body.toUserId, isActive: true },
    select: { id: true, firstName: true, lastName: true },
  });
  if (!to) throw ApiError(400, "That person is not an active user", "INVALID_ASSIGNEE");

  const clients = await prisma.client.findMany({
    where: { id: { in: body.clientIds }, deletedAt: null, ...(await clientScopeWhere(req.user, req.scope!)) },
    select: { id: true, name: true },
  });
  if (!clients.length) throw ApiError(404, "None of those clients are yours to transfer", "NOT_FOUND");

  const toName = [to.firstName, to.lastName].filter(Boolean).join(" ");
  let movedClients = 0;
  let movedSpocs = 0;

  for (const c of clients) {
    await prisma.$transaction(async (tx) => {
      // close whoever is on it now, then put the new owner on — the ended rows ARE the history
      await tx.clientAssignment.updateMany({
        where: { clientId: c.id, endedAt: null, userId: { not: to.id } },
        data: { endedAt: new Date() },
      });
      const already = await tx.clientAssignment.findFirst({
        where: { clientId: c.id, userId: to.id, endedAt: null },
        select: { id: true },
      });
      if (!already) {
        await tx.clientAssignment.create({
          data: { clientId: c.id, userId: to.id, assignedById: req.user.id, note: body.note ?? null },
        });
        movedClients += 1;
      }

      if (body.withSpocs) {
        const spocs = await tx.clientSpoc.findMany({
          where: { clientId: c.id, isActive: true, handlerId: { not: to.id } },
          select: { id: true },
        });
        if (spocs.length) {
          const ids = spocs.map((s) => s.id);
          await tx.clientSpocAssignment.updateMany({
            where: { spocId: { in: ids }, endedAt: null },
            data: { endedAt: new Date() },
          });
          await tx.clientSpoc.updateMany({ where: { id: { in: ids } }, data: { handlerId: to.id } });
          await tx.clientSpocAssignment.createMany({
            data: ids.map((spocId) => ({
              spocId,
              assignedToId: to.id,
              assignedById: req.user.id,
              reason: body.note ?? "Transferred with the client",
            })),
          });
          movedSpocs += ids.length;
        }
      }

      await logClientActivity(tx, {
        clientId: c.id,
        actorId: req.user.id,
        type: "CLIENT_ASSIGNED",
        summary: `Transferred to ${toName}${body.withSpocs ? " with its SPOCs" : ""}${body.note ? ` — ${body.note}` : ""}`,
      });
    });
  }

  res.json({
    success: true,
    message: `${clients.length} client${clients.length === 1 ? "" : "s"} transferred to ${toName}`,
    data: { clients: clients.length, newlyAssigned: movedClients, spocs: movedSpocs },
  });
};
