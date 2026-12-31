// File: handover.service.ts
// Path: src/services/handover.service.ts
//
// Handovers (25 Nov 2026): when a person leaves (or moves teams) their work goes to someone else.
//   holdings(userId)   what they still hold: clients (active assignments), SPOCs they handle, open tasks.
//   handOver(...)      move all of it, or the rows picked, to one person (repeat to split). History is
//                      kept: the old person's assignment / SPOC spell gets an end date, the new one starts;
//                      their notes, calls and status changes stay under their own name. The client timeline
//                      gets "Handed over from A to B". Open tasks move to the new person.
//   announceLeaver()   a person was deactivated with work on them → their team lead, manager and the people
//                      who manage users are told (bell + email).
// A SPOC has exactly one handler; a client may have several people — the new person is added beside
// any others, the leaver is taken off.

import type { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { notifyUsers, usersWithPermission } from "@/services/notification.service";
import { emailUsers, workEmailHtml } from "@/services/email.service";
import { ApiError } from "@/utils/httpError";

const PERSON = { id: true, firstName: true, lastName: true, email: true, isActive: true } as const;
export const nameOf = (u: { firstName: string; lastName?: string | null }) => `${u.firstName} ${u.lastName ?? ""}`.trim();

/** the same words for work everywhere: open / in progress / overdue / done */
export const workStatus = (t: { status: string; dueAt: Date | null }) =>
  t.status === "DONE" ? "DONE" : t.dueAt && t.dueAt < new Date() ? "OVERDUE" : t.status === "IN_PROGRESS" ? "IN_PROGRESS" : "OPEN";

/**
 * Everything one person holds — and what was already transferred from them — for the handover screen.
 *   clients: assigned now (status PENDING) or transferred earlier (TRANSFERRED, with the item to reverse);
 *            with `to`: ALREADY_THEIRS when the receiver is already one of the client's people.
 *   spocs:   the SPOCs they handle now (PENDING) or handed earlier (TRANSFERRED).
 *   works:   their open tasks / calls / meetings (they move on their own with their SPOC or client).
 *   receiver (with `to`): who they are and what they already hold.
 */
export async function holdings(userId: string, toUserId?: string | null) {
  const now = new Date();
  const [assigned, spocs, tasks, items, doneCount] = await Promise.all([
    prisma.clientAssignment.findMany({ where: { userId, endedAt: null, client: { deletedAt: null } }, select: { assignedAt: true, clientId: true } }),
    prisma.clientSpoc.findMany({
      where: { handlerId: userId, isActive: true },
      select: { id: true, clientId: true, firstName: true, lastName: true, designation: true, email: true, phone: true, salesStatus: { select: { label: true } } },
      orderBy: { firstName: "asc" },
    }),
    prisma.workTask.findMany({
      where: { assigneeId: userId, status: { not: "DONE" }, client: { deletedAt: null } },
      select: { id: true, kind: true, title: true, dueAt: true, status: true, clientId: true, spocId: true },
      orderBy: [{ dueAt: { sort: "asc", nulls: "last" } }],
    }),
    // what was already handed over from them (not reversed)
    prisma.handoverItem.findMany({
      where: { handover: { fromUserId: userId }, reversedAt: null },
      select: { id: true, kind: true, refId: true, clientId: true, receiverHadIt: true, handover: { select: { toUserId: true, createdAt: true } } },
    }),
    prisma.workTask.count({ where: { assigneeId: userId, status: "DONE" } }),
  ]);
  const movedSpocIds = items.filter((i) => i.kind === "SPOC").map((i) => i.refId);
  const movedSpocs = movedSpocIds.length
    ? await prisma.clientSpoc.findMany({
        where: { id: { in: movedSpocIds } },
        select: { id: true, clientId: true, firstName: true, lastName: true, designation: true, email: true, phone: true, salesStatus: { select: { label: true } } },
      })
    : [];
  const clientIds = [...new Set([...assigned.map((a) => a.clientId), ...spocs.map((x) => x.clientId), ...tasks.map((t) => t.clientId), ...items.map((i) => i.clientId)])];
  const userIds = [...new Set([...items.map((i) => i.handover.toUserId), ...(toUserId ? [toUserId] : [])])];
  const [clients, users, lastAct, receiverOn] = await Promise.all([
    prisma.client.findMany({
      where: { id: { in: clientIds } },
      select: {
        id: true, name: true, entityType: true, isInstitution: true, isGovt: true, status: true,
        businessUnit: { select: { name: true } },
        assignments: { where: { endedAt: null, userId: { not: userId } }, select: { userId: true, user: { select: { firstName: true, lastName: true } } } },
        _count: { select: { spocs: { where: { isActive: true } } } },
      },
      orderBy: { name: "asc" },
    }),
    prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, firstName: true, lastName: true } }),
    prisma.clientActivity.groupBy({ by: ["clientId"], where: { clientId: { in: clientIds } }, _max: { createdAt: true } }),
    toUserId ? prisma.clientAssignment.findMany({ where: { userId: toUserId, endedAt: null, clientId: { in: clientIds } }, select: { clientId: true } }) : Promise.resolve([]),
  ]);
  const name = new Map(users.map((u) => [u.id, nameOf(u)]));
  const since = new Map(assigned.map((a) => [a.clientId, a.assignedAt]));
  const last = new Map(lastAct.map((r) => [r.clientId, r._max.createdAt]));
  const theirs = new Set(receiverOn.map((r) => r.clientId));
  const transferredClient = new Map(items.filter((i) => i.kind === "CLIENT").map((i) => [i.clientId, i]));
  const works = tasks.map((t) => ({ ...t, state: workStatus(t) }));
  const worksBy = (pred: (t: (typeof works)[number]) => boolean) => {
    const l = works.filter(pred);
    return { pending: l.length, overdue: l.filter((t) => t.state === "OVERDUE").length, meetings: l.filter((t) => t.kind === "MEETING").length };
  };
  const moved = (i: (typeof items)[number]) => ({ itemId: i.id, to: { id: i.handover.toUserId, name: name.get(i.handover.toUserId) ?? "—" }, at: i.handover.createdAt });

  return {
    clients: clients.map((c) => {
      const t = transferredClient.get(c.id);
      const status = since.has(c.id) ? (toUserId && theirs.has(c.id) ? "ALREADY_THEIRS" : "PENDING") : t ? "TRANSFERRED" : "NOT_ASSIGNED";
      return {
        id: c.id,
        name: c.name,
        kind: c.isInstitution || c.entityType === "INSTITUTION" ? "Institution" : c.isGovt || c.entityType === "GOVERNMENT" ? "Government" : "Company",
        businessUnit: c.businessUnit,
        /** PENDING = assigned to them, to transfer · ALREADY_THEIRS = the receiver is on it too (only SPOCs / works move)
         *  TRANSFERRED = done earlier (reversible) · NOT_ASSIGNED = they only have SPOCs / works there */
        status,
        since: since.get(c.id) ?? null,
        transfer: t ? moved(t) : null,
        others: c.assignments.map((a) => ({ id: a.userId, name: nameOf(a.user) })),
        totalSpocs: c._count.spocs,
        theirSpocs: spocs.filter((x) => x.clientId === c.id).length,
        works: worksBy((w) => w.clientId === c.id),
        lastActivity: last.get(c.id) ?? null,
      };
    }),
    spocs: [
      ...spocs.map((x) => ({ ...x, salesStatus: x.salesStatus?.label ?? null, status: "PENDING" as const, transfer: null, works: worksBy((w) => w.spocId === x.id) })),
      ...movedSpocs.map((x) => {
        const i = items.find((it) => it.kind === "SPOC" && it.refId === x.id)!;
        return { ...x, salesStatus: x.salesStatus?.label ?? null, status: "TRANSFERRED" as const, transfer: moved(i), works: { pending: 0, overdue: 0, meetings: 0 } };
      }),
    ],
    works,
    doneWorks: doneCount,
    movedItems: items.length,
  };
}

/** who receives: their details and what they hold now — to check they can take it */
export async function receiverCard(userId: string, fromUserId: string) {
  const u = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, firstName: true, lastName: true, email: true, isActive: true, role: { select: { name: true } }, teamLead: { select: { firstName: true, lastName: true } }, designation: { select: { name: true } } },
  });
  if (!u) throw ApiError(404, "Person not found", "NOT_FOUND");
  const [load, works, overdue, common] = await Promise.all([
    holdingCounts(userId),
    prisma.workTask.count({ where: { assigneeId: userId, status: { not: "DONE" } } }),
    prisma.workTask.count({ where: { assigneeId: userId, status: { not: "DONE" }, dueAt: { lt: new Date() } } }),
    prisma.clientAssignment.count({
      where: { userId, endedAt: null, client: { assignments: { some: { userId: fromUserId, endedAt: null } } } },
    }),
  ]);
  return {
    id: u.id, name: nameOf(u), email: u.email, isActive: u.isActive, role: u.role?.name ?? null,
    designation: u.designation?.name ?? null, teamLead: u.teamLead ? nameOf(u.teamLead) : null,
    clients: load.clients, spocs: load.spocs, pendingWorks: works, overdueWorks: overdue, commonClients: common,
    canReceive: u.isActive && u.id !== fromUserId,
    warning: !u.isActive ? "This person is not active" : u.id === fromUserId ? "That is the same person" : null,
  };
}

export const holdingCounts = async (userId: string) => {
  const [clients, spocs, tasks] = await Promise.all([
    prisma.clientAssignment.count({ where: { userId, endedAt: null, client: { deletedAt: null } } }),
    prisma.clientSpoc.count({ where: { handlerId: userId, isActive: true } }),
    prisma.workTask.count({ where: { assigneeId: userId, status: { not: "DONE" }, client: { deletedAt: null } } }),
  ]);
  return { clients, spocs, tasks, total: clients + spocs + tasks };
};

/** holdingCounts for many people at once: three grouped queries, not three per person. The people come as a
 *  filter, not a list of ids: 2,500 leavers' ids took longer to send than the counts take to run. */
export const holdingCountsFor = async (who: Prisma.UserWhereInput) => {
  const [clients, spocs, tasks] = await Promise.all([
    prisma.clientAssignment.groupBy({ by: ["userId"], where: { user: who, endedAt: null, client: { deletedAt: null } }, _count: { _all: true } }),
    prisma.clientSpoc.groupBy({ by: ["handlerId"], where: { handler: who, isActive: true }, _count: { _all: true } }),
    prisma.workTask.groupBy({ by: ["assigneeId"], where: { assignee: who, status: { not: "DONE" }, client: { deletedAt: null } }, _count: { _all: true } }),
  ]);
  const c = new Map(clients.map((r) => [r.userId, r._count._all]));
  const s = new Map(spocs.map((r) => [r.handlerId, r._count._all]));
  const t = new Map(tasks.map((r) => [r.assigneeId, r._count._all]));
  return (id: string) => {
    const n = { clients: c.get(id) ?? 0, spocs: s.get(id) ?? 0, tasks: t.get(id) ?? 0 };
    return { ...n, total: n.clients + n.spocs + n.tasks };
  };
};

export interface HandOverInput {
  toUserId: string;
  /** the clients whose assignment moves (theirs → the receiver) */
  clientIds: string[];
  /** the SPOCs whose handler changes */
  spocIds: string[];
  note?: string | null | undefined;
}

/**
 * Move clients and SPOCs; their pending works follow on their own:
 *   a work of a moved SPOC → the SPOC's new handler; else a work at a moved client → the client's new person.
 * Done works stay with the old person (their history). Everything is recorded (Handover + items).
 */
export async function handOver(actor: { id: string; firstName: string; lastName: string }, fromUserId: string, input: HandOverInput) {
  if (fromUserId === input.toUserId) throw ApiError(400, "Pick someone else to receive the work", "SAME_USER");
  const [from, to] = await Promise.all([
    prisma.user.findUnique({ where: { id: fromUserId }, select: PERSON }),
    prisma.user.findUnique({ where: { id: input.toUserId }, select: { ...PERSON, tenantId: true } }),
  ]);
  if (!from) throw ApiError(404, "Person not found", "NOT_FOUND");
  if (!to?.isActive) throw ApiError(400, "The person receiving the work must be an active user", "INACTIVE_TARGET");
  const now = new Date();
  const note = input.note?.trim() || null;
  const label = `Handed over from ${nameOf(from)} to ${nameOf(to)}`;

  const result = await prisma.$transaction(
    async (tx) => {
      const handover = await tx.handover.create({ data: { tenantId: to.tenantId, fromUserId, toUserId: to.id, byUserId: actor.id, note } });
      const items: Prisma.HandoverItemCreateManyInput[] = [];

      // ── clients: the old person comes off; the receiver goes on (unless already on it)
      const cAs = await tx.clientAssignment.findMany({
        where: { userId: fromUserId, endedAt: null, clientId: { in: input.clientIds } },
        select: { id: true, clientId: true, role: true },
      });
      // a person can be on a client as Assigned Sales AND as developer: each role moves as it is
      const clientIds = [...new Set(cAs.map((a) => a.clientId))];
      if (cAs.length) {
        await tx.clientAssignment.updateMany({ where: { id: { in: cAs.map((a) => a.id) } }, data: { endedAt: now } });
        const recv = await tx.clientAssignment.findMany({ where: { userId: to.id, endedAt: null, clientId: { in: clientIds } }, select: { clientId: true, role: true } });
        const had = new Set(recv.map((a) => a.clientId));
        const hadRole = new Set(recv.map((a) => `${a.clientId}|${a.role}`));
        await tx.clientAssignment.createMany({
          data: cAs
            .filter((a) => !hadRole.has(`${a.clientId}|${a.role}`))
            .map((a) => ({ clientId: a.clientId, userId: to.id, role: a.role, assignedById: actor.id, assignedAt: now, note: note ?? label })),
        });
        for (const clientId of clientIds) items.push({ handoverId: handover.id, kind: "CLIENT", refId: clientId, clientId, receiverHadIt: had.has(clientId) });
        await tx.clientActivity.createMany({
          data: clientIds.map((clientId) => ({
            clientId, actorId: actor.id, type: "CLIENT_ASSIGNED" as const,
            summary: had.has(clientId) ? `${label} (already on the client — only their SPOCs and works moved)` : label,
            meta: { handover: true, handoverId: handover.id, fromUserId, toUserId: to.id, note } as Prisma.InputJsonValue, createdAt: now,
          })),
        });
      }

      // ── SPOCs: one handler each
      const spocs = await tx.clientSpoc.findMany({
        where: { handlerId: fromUserId, isActive: true, id: { in: input.spocIds } },
        select: { id: true, clientId: true, firstName: true, lastName: true },
      });
      const spocIds = spocs.map((x) => x.id);
      if (spocs.length) {
        await tx.clientSpocAssignment.updateMany({ where: { spocId: { in: spocIds }, endedAt: null }, data: { endedAt: now } });
        await tx.clientSpocAssignment.createMany({ data: spocIds.map((spocId) => ({ spocId, assignedToId: to.id, assignedById: actor.id, reason: note ?? label, assignedAt: now })) });
        await tx.clientSpoc.updateMany({ where: { id: { in: spocIds } }, data: { handlerId: to.id } });
        for (const x of spocs) items.push({ handoverId: handover.id, kind: "SPOC", refId: x.id, clientId: x.clientId });
        await tx.clientActivity.createMany({
          data: spocs.map((x) => ({
            clientId: x.clientId, spocId: x.id, actorId: actor.id, type: "SPOC_REASSIGNED" as const,
            summary: `SPOC ${nameOf(x)} — ${label.charAt(0).toLowerCase()}${label.slice(1)}`,
            meta: { handover: true, handoverId: handover.id, fromUserId, toUserId: to.id, note } as Prisma.InputJsonValue, createdAt: now,
          })),
        });
      }

      // ── pending works follow on their own (SPOC first, else client)
      const works = await tx.workTask.findMany({
        where: {
          assigneeId: fromUserId,
          status: { not: "DONE" },
          OR: [{ spocId: { in: spocIds } }, { clientId: { in: clientIds } }],
        },
        select: { id: true, clientId: true, spocId: true },
      });
      // a work whose SPOC stays with someone else, at a moved client, still moves with the client
      if (works.length) {
        await tx.workTask.updateMany({ where: { id: { in: works.map((w) => w.id) } }, data: { assigneeId: to.id } });
        for (const w of works) {
          const viaSpoc = !!w.spocId && spocIds.includes(w.spocId);
          items.push({ handoverId: handover.id, kind: "TASK", refId: w.id, clientId: w.clientId, viaKind: viaSpoc ? "SPOC" : "CLIENT", viaRefId: viaSpoc ? w.spocId : w.clientId });
        }
      }
      if (items.length) await tx.handoverItem.createMany({ data: items });
      else await tx.handover.delete({ where: { id: handover.id } });

      const counts = { clients: clientIds.length, spocs: spocIds.length, works: works.length };
      if (items.length) {
        await notifyUsers(tx, [to.id], actor.id, {
          type: "HANDOVER_DONE",
          title: `${nameOf(from)}'s work was handed to you`,
          body: `${counts.clients} clients · ${counts.spocs} SPOCs · ${counts.works} pending works${note ? ` — ${note}` : ""}`,
          link: "/dashboard?tab=today",
          referenceId: from.id,
          referenceType: "USER",
        });
      }
      return counts;
    },
    { timeout: 120_000 },
  );

  if (result.clients + result.spocs + result.works) {
    emailUsers([to.id], `${nameOf(from)}'s work was handed to you`, workEmailHtml({
      title: `${nameOf(from)}'s work is now yours`,
      lines: [
        `${nameOf(actor)} handed you ${result.clients} clients and ${result.spocs} SPOCs, with ${result.works} pending works (tasks, calls, meetings).`,
        ...(note ? [`Note: ${note}`] : []),
        "The pending works are on your Today list; the history stays on each client.",
      ],
      link: "/dashboard?tab=today",
      button: "Open my Today list",
    }));
  }
  return { moved: result, left: await holdingCounts(fromUserId), to: { id: to.id, name: nameOf(to) } };
}

/**
 * Undo one transferred client or SPOC (a mistake): it goes back to the old person — and so do the works
 * that moved with it in that transfer. Reversing a client also reverses that transfer's SPOCs at the client
 * (and their works), so nothing is left half-moved. A SPOC someone has since given to a third person stays.
 */
export async function reverseItem(actor: { id: string }, itemId: string) {
  const it = await prisma.handoverItem.findUnique({ where: { id: itemId }, include: { handover: true } });
  if (!it || it.kind === "TASK") throw ApiError(404, "Nothing to reverse", "NOT_FOUND");
  if (it.reversedAt) throw ApiError(400, "Already reversed", "ALREADY_REVERSED");
  const { fromUserId, toUserId } = it.handover;
  if (it.kind === "SPOC") {
    const now = await prisma.clientSpoc.findUnique({ where: { id: it.refId }, select: { handlerId: true } });
    if (now?.handlerId !== toUserId) throw ApiError(409, "This SPOC has moved on to someone else since — reassign it from its page", "MOVED_ON");
  }
  const [from, to] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: fromUserId }, select: { firstName: true, lastName: true } }),
    prisma.user.findUniqueOrThrow({ where: { id: toUserId }, select: { firstName: true, lastName: true } }),
  ]);
  const now = new Date();
  const label = `Handover reversed — back from ${nameOf(to)} to ${nameOf(from)}`;
  const done = { clients: 0, spocs: 0, works: 0 };
  await prisma.$transaction(async (tx) => {
    const undo = async (item: { id: string; kind: "CLIENT" | "SPOC" | "TASK"; refId: string; clientId: string; receiverHadIt: boolean }) => {
      if (item.kind === "CLIENT") {
        if (!item.receiverHadIt)
          await tx.clientAssignment.updateMany({ where: { clientId: item.refId, userId: toUserId, endedAt: null }, data: { endedAt: now } });
        const back = await tx.clientAssignment.findFirst({ where: { clientId: item.refId, userId: fromUserId, endedAt: null } });
        if (!back) {
          // put them back in the role they had (Assigned Sales or developer)
          const last = await tx.clientAssignment.findFirst({ where: { clientId: item.refId, userId: fromUserId, endedAt: { not: null } }, orderBy: { endedAt: "desc" }, select: { role: true } });
          await tx.clientAssignment.create({ data: { clientId: item.refId, userId: fromUserId, role: last?.role ?? "SALES", assignedById: actor.id, assignedAt: now, note: label } });
        }
        await tx.clientActivity.create({ data: { clientId: item.refId, actorId: actor.id, type: "CLIENT_ASSIGNED", summary: label, meta: { handover: true, reversed: true, itemId: item.id } } });
        done.clients++;
      } else {
        await tx.clientSpocAssignment.updateMany({ where: { spocId: item.refId, endedAt: null }, data: { endedAt: now } });
        await tx.clientSpocAssignment.create({ data: { spocId: item.refId, assignedToId: fromUserId, assignedById: actor.id, reason: label, assignedAt: now } });
        await tx.clientSpoc.update({ where: { id: item.refId }, data: { handlerId: fromUserId } });
        await tx.clientActivity.create({ data: { clientId: item.clientId, spocId: item.refId, actorId: actor.id, type: "SPOC_REASSIGNED", summary: label, meta: { handover: true, reversed: true, itemId: item.id } } });
        done.spocs++;
      }
      // the works that moved with it go back (if the receiver hasn't finished them)
      const withIt = await tx.handoverItem.findMany({ where: { handoverId: it.handoverId, kind: "TASK", viaKind: item.kind, viaRefId: item.refId, reversedAt: null } });
      if (withIt.length) {
        const r = await tx.workTask.updateMany({ where: { id: { in: withIt.map((w) => w.refId) }, assigneeId: toUserId, status: { not: "DONE" } }, data: { assigneeId: fromUserId } });
        done.works += r.count;
        await tx.handoverItem.updateMany({ where: { id: { in: withIt.map((w) => w.id) } }, data: { reversedAt: now, reversedById: actor.id } });
      }
      await tx.handoverItem.update({ where: { id: item.id }, data: { reversedAt: now, reversedById: actor.id } });
    };
    await undo(it);
    if (it.kind === "CLIENT") {
      const spocItems = await tx.handoverItem.findMany({ where: { handoverId: it.handoverId, kind: "SPOC", clientId: it.refId, reversedAt: null } });
      const still = new Set(
        (await tx.clientSpoc.findMany({ where: { id: { in: spocItems.map((x) => x.refId) }, handlerId: toUserId }, select: { id: true } })).map((x) => x.id),
      );
      for (const x of spocItems) if (still.has(x.refId)) await undo(x);
    }
  });
  return { reversed: it.kind, ...done };
}

export async function announceLeaver(actor: { id: string }, userId: string) {
  const counts = await holdingCounts(userId);
  if (!counts.total) return counts;
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { firstName: true, lastName: true, teamLeadId: true, reportingToId: true } });
  if (!u) return counts;
  const admins = await usersWithPermission("users.deactivate");
  const to = [u.teamLeadId, u.reportingToId, ...admins.map((a) => a.id)].filter((x): x is string => !!x && x !== userId);
  const title = `${nameOf(u)} left — their work needs a new owner`;
  const body = `${counts.clients} clients · ${counts.spocs} SPOCs · ${counts.tasks} open tasks`;
  await notifyUsers(prisma, to, actor.id, {
    type: "HANDOVER_NEEDED",
    severity: "WARNING",
    title,
    body,
    link: `/admin/handovers?user=${userId}`,
    referenceId: userId,
    referenceType: "USER",
  });
  emailUsers(
    to.filter((id) => id !== actor.id), // the one who deactivated them knows already
    title,
    workEmailHtml({
      title,
      lines: [`${nameOf(u)} was deactivated and still holds ${body}.`, "Hand them to someone in the team so nothing goes cold."],
      link: `/admin/handovers?user=${userId}`,
      button: "Reassign their work",
    }),
  );
  return counts;
}
