// File: handover.controller.ts
// Path: src/controller/handover.controller.ts
//
// Handovers (25 Nov 2026) — moving a leaver's (or mover's) clients, SPOCs and open tasks to someone else.
// Needs "assign clients" AND "assign SPOCs"; both people must be inside the caller's assign scope
// (a team lead / manager: their reporting line; Operations Executive / super admin: everyone).

import type { Request, Response } from "express";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { resolveScopeUserIds } from "@/services/scope.service";
import { handOver, holdingCountsFor, holdings, nameOf, receiverCard, reverseItem } from "@/services/handover.service";
import { ApiError } from "@/utils/httpError";

export const handOverBody = z.object({
  toUserId: z.string().uuid(),
  /** clients whose assignment moves; their pending works follow on their own */
  clientIds: z.array(z.string().uuid()).max(20_000).default([]),
  /** SPOCs whose handler changes; their pending works follow on their own */
  spocIds: z.array(z.string().uuid()).max(50_000).default([]),
  note: z.string().trim().max(300).nullable().optional(),
});

const inScope = async (req: Request, ...userIds: string[]) => {
  const ids = await resolveScopeUserIds(req.user, req.scope!);
  if (ids && userIds.some((u) => !ids.includes(u))) throw ApiError(403, "That person is outside your team", "OUT_OF_SCOPE");
};
const needSpocAssign = (req: Request) => {
  if (!req.permissions?.["spocs.assign"]) throw ApiError(403, "Handing work over needs “Assign SPOCs” too", "FORBIDDEN");
};

// GET /handovers/pending — people who left with work still on them (inside your team); placeholder = a CASPA account
// imported without a login (listed apart, not counted as a leaver)
export const pendingHandovers = async (req: Request, res: Response) => {
  const ids = await resolveScopeUserIds(req.user, req.scope!);
  const who = { isActive: false, ...(ids && { id: { in: ids } }) };
  const [left, countsOf] = await Promise.all([
    prisma.user.findMany({
      where: who,
      select: { id: true, firstName: true, lastName: true, email: true, updatedAt: true, teamLead: { select: { id: true, firstName: true, lastName: true } } },
      orderBy: { updatedAt: "desc" },
    }),
    holdingCountsFor(who),
  ]);
  const rows = [];
  for (const u of left) {
    const c = countsOf(u.id);
    // CASPA staff imported without a login ("Legacy user 4201", …@legacy.sfjbs.invalid) never left —
    // their work just has no active owner yet; the page lists them apart
    if (c.total) rows.push({ ...u, name: nameOf(u), counts: c, placeholder: u.email.endsWith("@legacy.sfjbs.invalid") });
  }
  res.json({ success: true, data: rows });
};

// GET /handovers/:userId?to=<receiver> — what this person holds and what was already transferred; with `to`, a client
// the receiver is already on shows as ALREADY_THEIRS
export const getHoldings = async (req: Request, res: Response) => {
  const { userId } = req.validatedParams as { userId: string };
  const to = typeof req.query.to === "string" && /^[0-9a-f-]{36}$/i.test(req.query.to) ? req.query.to : null;
  await inScope(req, userId, ...(to ? [to] : []));
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, firstName: true, lastName: true, email: true, isActive: true, teamLead: { select: { firstName: true, lastName: true } } } });
  if (!u) throw ApiError(404, "Person not found", "NOT_FOUND");
  res.json({ success: true, data: { user: { ...u, name: nameOf(u), teamLead: u.teamLead ? nameOf(u.teamLead) : null }, ...(await holdings(userId, to)) } });
};

// GET /handovers/receiver/:toUserId?from=<userId> — the receiver's card: who they are, what they hold, shared clients
export const getReceiver = async (req: Request, res: Response) => {
  const { toUserId } = req.validatedParams as { toUserId: string };
  const from = typeof req.query.from === "string" ? req.query.from : "";
  await inScope(req, toUserId);
  res.json({ success: true, data: await receiverCard(toUserId, from) });
};

// POST /handovers/:userId — move the picked clients and SPOCs to toUserId; their pending works follow on their own
export const postHandover = async (req: Request, res: Response) => {
  needSpocAssign(req);
  const { userId } = req.validatedParams as { userId: string };
  const body = req.validatedBody as z.infer<typeof handOverBody>;
  await inScope(req, userId, body.toUserId);
  const r = await handOver(req.user, userId, body);
  res.json({
    success: true,
    message: `Handed ${r.moved.clients} clients and ${r.moved.spocs} SPOCs (${r.moved.works} pending works) to ${r.to.name}`,
    data: r,
  });
};

// POST /handovers/items/:itemId/reverse — undo one transferred client / SPOC (and the works that moved with it)
export const postReverse = async (req: Request, res: Response) => {
  needSpocAssign(req);
  const { itemId } = req.validatedParams as { itemId: string };
  const it = await prisma.handoverItem.findUnique({ where: { id: itemId }, select: { handover: { select: { fromUserId: true, toUserId: true } } } });
  if (!it) throw ApiError(404, "Nothing to reverse", "NOT_FOUND");
  await inScope(req, it.handover.fromUserId, it.handover.toUserId);
  res.json({ success: true, message: "Reversed", data: await reverseItem(req.user, itemId) });
};
