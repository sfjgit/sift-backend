// File: lineSales.controller.ts
// Path: src/controller/lineSales.controller.ts
//
// A B2B client's Assigned Sales for KaaS or TaaS (CASPA assign_kaas / assign_taas; table ClientLineSales). Call
// Priority lists that line's SPOCs for these people. The client's own Assigned Sales (CSR) are ClientAssignment,
// in clientAssignment.controller.ts; the same dialog edits both, and the same rules hold: clients.assign, only
// clients you may see, only people inside your assign scope.
//   GET  /clients/:id/line-sales   { KAAS: person[], TAAS: person[] }
//   POST /clients/line-sales       one or many clients, one line: add / remove / replace

import type { Request, Response } from "express";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { clientScopeWhere, resolveScopeUserIds } from "@/services/scope.service";
import { logClientActivity } from "@/services/clientActivity.service";
import { notifyUsers } from "@/services/notification.service";
import { ApiError, notFound } from "@/utils/httpError";

const LINES = { KAAS: "KaaS", TAAS: "TaaS" } as const;
type Line = keyof typeof LINES;
const PERSON = { id: true, firstName: true, lastName: true, email: true, isActive: true } as const;
const nameOf = (u: { firstName: string; lastName: string | null }) => `${u.firstName} ${u.lastName ?? ""}`.trim();

export const lineSalesBody = z
  .object({
    clientIds: z.array(z.string().uuid()).min(1).max(500),
    line: z.enum(["KAAS", "TAAS"]),
    userIds: z.array(z.string().uuid()).max(50),
    mode: z.enum(["add", "remove", "replace"]).default("add"),
    note: z.string().trim().max(500).optional(),
  })
  // an empty "replace" clears one client's line; for many clients that is too easy to do by mistake
  .refine((b) => b.userIds.length > 0 || (b.mode === "replace" && b.clientIds.length === 1), "Pick at least one person");

export const listLineSales = async (req: Request, res: Response) => {
  const { id } = req.validatedParams as { id: string };
  const client = await prisma.client.findFirst({
    where: { id, deletedAt: null, ...(await clientScopeWhere(req.user, req.scope!)) },
    select: { lineSales: { select: { serviceLine: { select: { code: true } }, user: { select: PERSON } }, orderBy: { createdAt: "asc" } } },
  });
  if (!client) throw notFound("Client");
  const of = (line: Line) => client.lineSales.filter((r) => r.serviceLine.code === line).map((r) => r.user);
  res.json({ success: true, data: { KAAS: of("KAAS"), TAAS: of("TAAS") } });
};

export const saveLineSales = async (req: Request, res: Response) => {
  const body = req.validatedBody as z.infer<typeof lineSalesBody>;
  const picked = [...new Set(body.userIds)];
  const [clients, line, users, inScope] = await Promise.all([
    prisma.client.findMany({
      where: { id: { in: body.clientIds }, deletedAt: null, ...(await clientScopeWhere(req.user, req.scope!)) },
      select: { id: true, name: true, businessUnit: { select: { code: true } }, lineSales: { where: { serviceLine: { code: body.line } }, select: { id: true, userId: true } } },
    }),
    prisma.serviceLine.findFirst({ where: { code: body.line }, select: { id: true } }),
    prisma.user.findMany({ where: { id: { in: picked } }, select: PERSON }),
    resolveScopeUserIds(req.user, req.scope!),
  ]);
  if (!line) throw notFound("Service line");
  if (!clients.length) throw notFound("Client");
  // the line's own salespeople exist for Enterprise clients only (Call Priority reads them there)
  const b2b = clients.filter((c) => c.businessUnit?.code === "B2B");
  if (!b2b.length) throw ApiError(400, `${LINES[body.line]} salespeople are kept for B2B clients only`, "NOT_B2B");

  const plan = b2b.map((c) => {
    const has = new Set(c.lineSales.map((r) => r.userId));
    return {
      client: c,
      add: body.mode === "remove" ? [] : picked.filter((u) => !has.has(u)),
      remove: body.mode === "add" ? [] : c.lineSales.filter((r) => (body.mode === "remove") === picked.includes(r.userId)),
    };
  }).filter((p) => p.add.length || p.remove.length);

  // whoever is added must be an active user; someone who left can still be taken off
  const active = new Set(users.filter((u) => u.isActive).map((u) => u.id));
  const added = new Set(plan.flatMap((p) => p.add));
  const removed = new Set(plan.flatMap((p) => p.remove.map((r) => r.userId)));
  if (users.length !== picked.length || [...added].some((u) => !active.has(u))) throw ApiError(400, "Some people are not active users", "INVALID_USERS");
  if (inScope && [...added, ...removed].some((u) => !inScope.includes(u)))
    throw ApiError(403, "You can only assign clients to people in your team", "OUT_OF_SCOPE");
  const names = new Map(
    (await prisma.user.findMany({ where: { id: { in: [...added, ...removed] } }, select: PERSON })).map((u) => [u.id, nameOf(u)]),
  );

  const label = LINES[body.line];
  const gotBy = new Map<string, { id: string; name: string }[]>(); // person → the clients they got: one notification each
  for (const p of plan) {
    await prisma.$transaction(async (tx) => {
      if (p.remove.length) await tx.clientLineSales.deleteMany({ where: { id: { in: p.remove.map((r) => r.id) } } });
      if (p.add.length)
        await tx.clientLineSales.createMany({
          data: p.add.map((userId) => ({ clientId: p.client.id, userId, serviceLineId: line.id, note: body.note ?? null })),
          skipDuplicates: true,
        });
      const parts = [
        p.add.length && `assigned to ${p.add.map((u) => names.get(u)).join(", ")}`,
        p.remove.length && `removed ${p.remove.map((r) => names.get(r.userId) ?? "someone").join(", ")}`,
      ].filter(Boolean);
      await logClientActivity(tx, {
        clientId: p.client.id,
        actorId: req.user.id,
        type: "CLIENT_ASSIGNED",
        summary: `${label} sales ${parts.join("; ")}`.slice(0, 300),
        meta: { line: body.line, added: p.add, removed: p.remove.map((r) => r.userId), note: body.note ?? null },
      });
    });
    for (const u of p.add) gotBy.set(u, [...(gotBy.get(u) ?? []), p.client]);
  }
  for (const [u, got] of gotBy)
    await prisma.$transaction((tx) =>
      notifyUsers(tx, [u], req.user.id, {
        type: "CLIENT_ASSIGNED",
        title: got.length === 1 ? `${got[0]!.name} was assigned to you for ${label}` : `${got.length} clients were assigned to you for ${label}`,
        body: body.note ?? `By ${nameOf(req.user)}`,
        link: got.length === 1 ? `/clients/${got[0]!.id}` : "/call-priority",
        referenceId: got[0]!.id,
        referenceType: "CLIENT",
      }),
    );

  res.json({
    success: true,
    message: "Assignment saved",
    data: {
      clients: b2b.length,
      added: plan.reduce((n, p) => n + p.add.length, 0),
      removed: plan.reduce((n, p) => n + p.remove.length, 0),
      notB2b: clients.length - b2b.length,
      notFound: body.clientIds.length - clients.length,
    },
  });
};
