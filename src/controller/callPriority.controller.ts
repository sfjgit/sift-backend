// File: callPriority.controller.ts
// Path: src/controller/callPriority.controller.ts
//
// CASPA's 📞 Call Priority (combined_spoc_dashboard.php b2ispoc_handleCallPriority / ..Save):
//   the list  = SPOCs a campaign mailed on the PREVIOUS WORKING DAY (Monday looks at Friday),
//               whose client has an Assigned Sales, who have a 10-digit mobile, and who are mine:
//               · Enterprise (B2B): I am the Assigned Sales, whoever added the SPOC (CASPA since 17 Dec 2026).
//                 CSR = the client's Assigned Sales, client tagged CSR-NEW; KaaS / TaaS = that line's own
//                 (ClientLineSales, from CASPA assign_kaas / assign_taas)
//               · every other SPOC, and one whose line has no active salesperson: I added it (spoc_by → handlerId)
//               Being on this list lets a salesperson see the row and log the call, not open the SPOC.
//   the save  = after the call: call status (15 fixed values), SPOC sales status, remarks,
//               follow-up date/time → a call-history entry, a comment, a task. As in CASPA any one of
//               them is enough: without a call status no call is logged, the remarks are a comment.
// Super admin sees every owner's list (pick one with ?userId=). From the dashboard ?owner= and ?f=
// carry its owner and filters, so the list holds what the button counted.

import { Request, Response } from "express";
import { z } from "zod";
import { CallStatus, Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { getReportingLineIds, resolveScopeUserIds, spocScopeWhere } from "@/services/scope.service";
import { spocListWhere, toSpocResponse } from "@/controller/spoc.controller";
import { listSpocsQuery } from "@/validators/client.validators";
import { logClientActivity } from "@/services/clientActivity.service";
import { assertLookupIds } from "@/services/lookup.service";
import { ApiError, notFound } from "@/utils/httpError";

const USER = { select: { id: true, firstName: true, lastName: true } } as const;
const who = (u: { id: string; firstName: string; lastName: string } | null) => (u ? { id: u.id, name: `${u.firstName} ${u.lastName}`.trim() } : null);

/** CASPA's 15 call statuses, in its order, with its labels */
export const CALL_STATUS_LABELS: Record<CallStatus, string> = {
  NO_ANSWER: "No Answer",
  BUSY: "Busy",
  SWITCHED_OFF: "Switched Off",
  WRONG_NUMBER: "Wrong Number",
  NUMBER_NOT_AVAILABLE: "Number Not Available",
  CONNECTED_NOT_RELEVANT: "Connected - Not Relevant",
  CONNECTED_ASK_TO_CALL_LATER: "Connected - Ask to Call Later",
  CONNECTED_INTERESTED: "Connected - Interested",
  CONNECTED_MEETING_REQUESTED: "Connected - Meeting Requested",
  MEETING_FIXED: "Meeting Fixed",
  EMAIL_PROPOSAL_REQUESTED: "Email/Proposal Requested",
  FOLLOW_UP_REQUIRED: "Follow-up Required",
  NOT_INTERESTED: "Not Interested",
  REFERRED_TO_ANOTHER_SPOC: "Referred to Another SPOC",
  DATA_CORRECTION_REQUIRED: "Data Correction Required",
};
const NEEDS_FOLLOW_UP: CallStatus[] = ["CONNECTED_ASK_TO_CALL_LATER", "CONNECTED_MEETING_REQUESTED", "FOLLOW_UP_REQUIRED"];
const CONNECTED: CallStatus[] = [
  "CONNECTED_NOT_RELEVANT", "CONNECTED_ASK_TO_CALL_LATER", "CONNECTED_INTERESTED", "CONNECTED_MEETING_REQUESTED",
  "MEETING_FIXED", "EMAIL_PROPOSAL_REQUESTED",
];

// ── dates: CASPA works in IST calendar days
const IST_MS = 330 * 60 * 1000;
const istDay = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);
const dayStart = (day: string) => new Date(new Date(`${day}T00:00:00Z`).getTime() - IST_MS);
const prevWorkingDay = (from = new Date()) => {
  const d = new Date(`${istDay(from)}T00:00:00Z`);
  do d.setUTCDate(d.getUTCDate() - 1); while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
};
const digits10 = (p: string | null | undefined) => (p ?? "").replace(/\D/g, "").length >= 10;

export const callPriorityQuery = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** one person's list, or "all" = my whole team (super admin: everyone) */
  userId: z.string().optional(),
  /** the dashboard's owner: mine, my team's, everyone I may see */
  owner: z.enum(["me", "team", "all"]).optional(),
  /** the dashboard's filters, whole, as a query string — parsed as the Leads board does */
  f: z.string().max(8000).optional(),
});
type CallPriorityQuery = z.infer<typeof callPriorityQuery>;

const B2B = { businessUnit: { code: "B2B" } } as const;
/** service lines with their own Assigned Sales per client (ClientLineSales) */
const LINES = ["KAAS", "TAAS"];
const lineSales = (code: string, user: Prisma.ClientLineSalesWhereInput): Prisma.ClientWhereInput => ({
  lineSales: { some: { serviceLine: { code }, ...user } },
});
const CSR_NEW = { contains: "csr-new", mode: "insensitive" } as const;
const ACTIVE_SALES = { endedAt: null, role: "SALES", user: { isActive: true } } as const;

/** Enterprise SPOCs that go by Assigned Sales, for these salespeople: CSR (clients tagged CSR-NEW), KaaS, TaaS */
const soldBy = (ids: string[]): Prisma.ClientSpocWhereInput => ({
  OR: [
    {
      ...B2B,
      serviceLine: { code: "CSR" },
      client: { company: { subCategory: CSR_NEW }, assignments: { some: { endedAt: null, role: "SALES", userId: { in: ids } } } },
    },
    ...LINES.map((code) => ({ ...B2B, serviceLine: { code }, client: lineSales(code, { userId: { in: ids } }) })),
  ],
});
/** all the others, spelled out: NOT over a missing registration or an empty tag would lose the row.
 *  A line whose salespeople have all left stays with the owner too, or it would be on nobody's list. */
const BY_OWNER: Prisma.ClientSpocWhereInput = {
  OR: [
    { businessUnit: { code: { not: "B2B" } } },
    { serviceLine: { code: { notIn: ["CSR", ...LINES] } } },
    {
      serviceLine: { code: "CSR" },
      OR: [
        { client: { company: null } },
        { client: { company: { subCategory: null } } },
        { client: { company: { subCategory: { not: { contains: "csr-new" }, mode: "insensitive" } } } },
        { client: { assignments: { none: ACTIVE_SALES } } },
      ],
    },
    ...LINES.map((code) => ({ serviceLine: { code }, client: { lineSales: { none: { serviceLine: { code }, user: { isActive: true } } } } })),
  ],
};
/** CASPA "client has Assigned Sales": the client's own, or those of the SPOC's line */
const HAS_SALES: Prisma.ClientSpocWhereInput = {
  OR: [
    { client: { assignments: { some: { endedAt: null, role: "SALES" } } } },
    ...LINES.map((code) => ({ ...B2B, serviceLine: { code }, client: lineSales(code, {}) })),
  ],
};
/** the call list of these people */
const listOf = (ids: string[]): Prisma.ClientSpocWhereInput => ({ OR: [soldBy(ids), { AND: [BY_OWNER, { handlerId: { in: ids } }] }] });

/** SPOCs I may see here: my usual ones, plus those I (or the people in my scope) sell to */
const listScope = async (req: Request): Promise<Prisma.ClientSpocWhereInput> => {
  const ids = await resolveScopeUserIds(req.user, req.scope!);
  return ids ? { OR: [await spocScopeWhere(req.user, req.scope!), soldBy(ids)] } : {};
};
/** the same for one SPOC's calls: a SPOC outside my usual scope only once a campaign mailed it */
const callScope = async (req: Request): Promise<Prisma.ClientSpocWhereInput> => {
  const ids = await resolveScopeUserIds(req.user, req.scope!);
  if (!ids) return {};
  return {
    OR: [
      await spocScopeWhere(req.user, req.scope!),
      { AND: [soldBy(ids), { campaignRecipients: { some: { sentAt: { not: null }, campaign: { channel: "EMAIL" } } } }] },
    ],
  };
};

const ownerFilter = async (req: Request, q: CallPriorityQuery): Promise<Prisma.ClientSpocWhereInput> => {
  const team = async () => listOf([req.user.id, ...(await getReportingLineIds(req.user.id))]);
  if (q.userId && q.userId !== "all") return listOf([q.userId]);
  if (q.userId === "all") return req.user.isSuperAdmin ? {} : team();
  if (q.owner === "me") return listOf([req.user.id]);
  if (q.owner === "team") return team();
  if (q.owner === "all" || req.user.isSuperAdmin) return {};
  return listOf([req.user.id]);
};

/** who can be on the list, whatever the day */
const listWhere = async (req: Request, q: CallPriorityQuery): Promise<Prisma.ClientSpocWhereInput> => ({
  AND: [
    await listScope(req),
    // the dashboard's filters only: who I may see is listScope's job
    ...(q.f ? [await spocListWhere({ user: req.user, scope: true }, listSpocsQuery.parse(Object.fromEntries(new URLSearchParams(q.f))))] : []),
    await ownerFilter(req, q),
    { phone: { not: null } },
    HAS_SALES,
  ],
});

/** GET /call-priority/count — the number on the dashboard's 📞 Call Priority button: the rows its list opens with */
export const countCallPriority = async (req: Request, res: Response) => {
  const q = req.validatedQuery as CallPriorityQuery;
  const from = dayStart(q.day ?? prevWorkingDay());
  const rows = await prisma.campaignRecipient.findMany({
    where: {
      sentAt: { gte: from, lt: new Date(from.getTime() + 86_400_000) },
      campaign: { channel: "EMAIL" },
      spoc: await listWhere(req, q),
    },
    distinct: ["spocId"],
    select: { spoc: { select: { phone: true } } },
  });
  res.json({ success: true, data: { count: rows.filter((r) => digits10(r.spoc.phone)).length } });
};

/** GET /call-priority — the day's list, plus the last 10 working days with counts for the day picker */
export const getCallPriority = async (req: Request, res: Response) => {
  const q = req.validatedQuery as CallPriorityQuery;
  const day = q.day ?? prevWorkingDay();
  const from = dayStart(day);
  const to = new Date(from.getTime() + 86_400_000);

  const spocWhere = await listWhere(req, q);

  // the last 10 working days, for the picker — one query over the window, alongside the day's own
  const days: string[] = [];
  for (let d = prevWorkingDay(new Date(dayStart(istDay(new Date())).getTime() + 86_400_000)); days.length < 10; d = prevWorkingDay(dayStart(d))) days.push(d);
  const recentQuery = prisma.campaignRecipient.findMany({
    where: { sentAt: { gte: dayStart(days[days.length - 1]!) }, campaign: { channel: "EMAIL" }, spoc: spocWhere },
    select: { spocId: true, sentAt: true },
  });
  const sendsQuery = prisma.campaignRecipient.findMany({
    where: { sentAt: { gte: from, lt: to }, campaign: { channel: "EMAIL" }, spoc: spocWhere },
    select: {
      spocId: true, stage: true, status: true, sentAt: true, senderEmail: true,
      campaign: { select: { id: true, name: true } },
    },
    orderBy: { sentAt: "asc" },
  });
  const [sends, recent] = await Promise.all([sendsQuery, recentQuery]);
  const bySpoc = new Map<string, typeof sends>();
  for (const s of sends) bySpoc.set(s.spocId, [...(bySpoc.get(s.spocId) ?? []), s]);

  const ids = [...bySpoc.keys()];
  // whose full record I may open: a SPOC listed only because I am its Assigned Sales stays closed
  const openQuery = ids.length
    ? prisma.clientSpoc.findMany({ where: { AND: [{ id: { in: ids } }, await spocScopeWhere(req.user, req.scope!)] }, select: { id: true } })
    : [];
  const spocsQuery = ids.length
    ? prisma.clientSpoc.findMany({
        where: { id: { in: ids } },
        select: {
          id: true, firstName: true, lastName: true, designation: true, email: true, phone: true,
          callStatus: true, callStatusAt: true, lastCallAt: true, leadStage: true,
          salesStatus: { select: { id: true, label: true } },
          businessUnit: { select: { code: true } },
          serviceLine: { select: { code: true } },
          handler: USER,
          client: {
            select: {
              id: true, name: true,
              assignments: { where: { endedAt: null, role: "SALES" }, select: { user: USER } },
              lineSales: { select: { user: USER, serviceLine: { select: { code: true } } } },
            },
          },
          _count: { select: { callEvents: true } },
          callEvents: { orderBy: { occurredAt: "desc" }, take: 10, select: { remarks: true, occurredAt: true, calledBy: USER } },
          notesList: { orderBy: { createdAt: "desc" }, take: 10, select: { content: true, createdAt: true, author: USER } },
        },
      })
    : [];
  const [spocs, openable] = await Promise.all([spocsQuery, openQuery]);
  const canOpen = new Set(openable.map((s) => s.id));

  const rows = spocs
    .filter((s) => digits10(s.phone))
    .map((raw) => {
      const s = toSpocResponse(raw, req.permissions!);
      const mails = bySpoc.get(s.id)!;
      const last = mails[mails.length - 1]!;
      const ofLine = s.businessUnit.code === "B2B" ? s.client.lineSales.filter((a) => a.serviceLine.code === s.serviceLine.code) : [];
      return {
        spocId: s.id,
        name: `${s.firstName} ${s.lastName ?? ""}`.trim(),
        designation: s.designation,
        email: s.email,
        phone: s.phone,
        client: { id: s.client.id, name: s.client.name },
        // the salespeople of the SPOC's own line when it has them (KaaS / TaaS), else the client's
        assignedSales: (ofLine.length ? ofLine : s.client.assignments).map((a) => who(a.user)!),
        owner: who(s.handler),
        canOpen: canOpen.has(s.id),
        campaigns: [...new Map(mails.map((m) => [m.campaign.id, m.campaign])).values()],
        stage: last.stage,
        mailStatus: last.status,
        sender: last.senderEmail,
        sentAt: last.sentAt,
        callStatus: s.callStatus,
        callStatusAt: s.callStatusAt,
        lastCallAt: s.lastCallAt,
        calledToday: !!s.lastCallAt && s.lastCallAt >= dayStart(istDay(new Date())),
        calls: s._count.callEvents,
        lastRemarks: s.callEvents[0]?.remarks ?? null,
        // CASPA shows the last 10 comments over the box; it stores a call's remarks as one of them
        comments: [
          ...s.notesList.map((n) => ({ text: n.content, at: n.createdAt, by: who(n.author)?.name ?? null })),
          ...s.callEvents.filter((e) => e.remarks).map((e) => ({ text: e.remarks!, at: e.occurredAt, by: who(e.calledBy)?.name ?? null })),
        ]
          .sort((a, b) => +b.at - +a.at)
          .filter((c, i, all) => all.findIndex((x) => x.text === c.text) === i)
          .slice(0, 10),
        salesStatus: s.salesStatus,
        leadStage: s.leadStage,
      };
    })
    .sort((a, b) => a.client.name.localeCompare(b.client.name));

  const perDay = new Map<string, Set<string>>();
  for (const r of recent) {
    const k = istDay(r.sentAt!);
    if (!perDay.has(k)) perDay.set(k, new Set());
    perDay.get(k)!.add(r.spocId);
  }

  res.json({
    success: true,
    data: {
      day,
      defaultDay: prevWorkingDay(),
      rows,
      totals: {
        spocs: rows.length,
        called: rows.filter((r) => r.lastCallAt && r.lastCallAt >= from).length,
        connected: rows.filter((r) => r.callStatus && CONNECTED.includes(r.callStatus) && r.callStatusAt && r.callStatusAt >= from).length,
        meetings: rows.filter((r) => r.callStatus === "MEETING_FIXED").length,
        skippedNoMobile: spocs.length - rows.length,
      },
      days: days.map((d) => ({ day: d, spocs: perDay.get(d)?.size ?? 0 })),
      statuses: Object.entries(CALL_STATUS_LABELS).map(([value, label]) => ({ value, label, needsFollowUp: NEEDS_FOLLOW_UP.includes(value as CallStatus) })),
    },
  });
};

export const logCallBody = z.object({
  /** left out = nothing about a call: only the comment, the sales status or the follow-up is saved */
  status: z.nativeEnum(CallStatus).optional(),
  remarks: z.string().trim().max(4000).optional(),
  /** ISO date-time of the call-back; required for the three "call again" statuses */
  followUpAt: z.string().datetime({ offset: true }).optional(),
  salesStatusId: z.string().uuid().nullable().optional(),
  source: z.enum(["MANUAL", "CALL_PRIORITY"]).default("MANUAL"),
}).refine((b) => b.status || b.remarks || b.followUpAt || b.salesStatusId !== undefined, {
  message: "Pick a status or type a comment",
});

/** POST /spocs/:id/calls — CASPA call_priority_save, usable from anywhere a SPOC is shown */
export const logCall = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const body = req.validatedBody as z.infer<typeof logCallBody>;
  const spoc = await prisma.clientSpoc.findFirst({
    where: { AND: [{ id }, await callScope(req)] },
    select: { id: true, tenantId: true, clientId: true, firstName: true, lastName: true, callStatus: true, salesStatusId: true },
  });
  if (!spoc) throw notFound("SPOC");
  const spocName = `${spoc.firstName} ${spoc.lastName ?? ""}`.trim();
  if (body.status && NEEDS_FOLLOW_UP.includes(body.status) && !body.followUpAt)
    throw ApiError(400, `"${CALL_STATUS_LABELS[body.status]}" needs a follow-up date and time`, "FOLLOW_UP_REQUIRED");
  if (body.salesStatusId) await assertLookupIds([body.salesStatusId], "SALES_STATUS", "salesStatusId");

  const now = new Date();
  const followUpAt = body.followUpAt ? new Date(body.followUpAt) : null;
  const event = await prisma.$transaction(async (tx) => {
    const task = followUpAt
      ? await tx.workTask.create({
          data: {
            tenantId: spoc.tenantId, clientId: spoc.clientId, spocId: spoc.id, kind: "CALL",
            title: body.status ? `Call back ${spocName} · ${CALL_STATUS_LABELS[body.status]}` : `Follow-up call · ${spocName}`,
            notes: body.remarks ?? null, dueAt: followUpAt, assigneeId: req.user.id, createdById: req.user.id,
          },
          select: { id: true },
        })
      : null;
    const ev = body.status
      ? await tx.spocCallEvent.create({
          data: {
            tenantId: spoc.tenantId, spocId: spoc.id, clientId: spoc.clientId,
            status: body.status, prevStatus: spoc.callStatus, remarks: body.remarks || null,
            followUpAt, followUpTaskId: task?.id ?? null, source: body.source, calledById: req.user.id, occurredAt: now,
          },
          include: { calledBy: USER },
        })
      : null;
    if (!body.status && body.remarks)
      await tx.clientNote.create({
        data: { clientId: spoc.clientId, spocId: spoc.id, authorId: req.user.id, content: body.remarks },
        select: { id: true },
      });
    await tx.clientSpoc.update({
      where: { id: spoc.id },
      data: {
        workedAt: now,
        ...(body.status && {
          callStatus: body.status, callStatusAt: now, callStatusById: req.user.id, lastCallAt: now,
          callConnected: CONNECTED.includes(body.status),
        }),
        ...(body.salesStatusId !== undefined && { salesStatusId: body.salesStatusId }),
      },
    });
    // a sales status changed from the call form is logged like any other change (SPOC Activity's history)
    if (body.salesStatusId !== undefined && (body.salesStatusId ?? null) !== spoc.salesStatusId) {
      const ids = [spoc.salesStatusId, body.salesStatusId].filter((x): x is string => !!x);
      const labels = new Map((await tx.lookup.findMany({ where: { id: { in: ids } }, select: { id: true, label: true } })).map((l) => [l.id, l.label]));
      const label = (x: string | null | undefined) => (x && labels.get(x)) || "No status";
      await logClientActivity(tx, {
        clientId: spoc.clientId, spocId: spoc.id, actorId: req.user.id, type: "SALES_STATUS_CHANGED",
        summary: `${label(spoc.salesStatusId)} → ${label(body.salesStatusId)}`,
        meta: { from: spoc.salesStatusId, to: body.salesStatusId ?? null, via: "call" },
      });
    }
    if (!body.status && body.remarks)
      await logClientActivity(tx, {
        clientId: spoc.clientId, spocId: spoc.id, actorId: req.user.id, type: "NOTE_ADDED",
        summary: body.remarks.length > 120 ? `${body.remarks.slice(0, 117)}...` : body.remarks,
      });
    if (ev && body.status) await logClientActivity(tx, {
      clientId: spoc.clientId, spocId: spoc.id, actorId: req.user.id, type: "INTERACTION_LOGGED",
      summary: `Called ${spocName}: ${CALL_STATUS_LABELS[body.status]}${body.remarks ? ` — ${body.remarks.slice(0, 140)}` : ""}`,
      meta: { callEventId: ev.id, status: body.status, ...(followUpAt && { followUpAt: followUpAt.toISOString() }) },
    });
    return ev;
  });
  res.status(201).json({ success: true, data: event && { ...event, calledBy: who(event.calledBy) } });
};

/** GET /spocs/:id/calls — the call history (CASPA s_call_history), newest first */
export const listCalls = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const spoc = await prisma.clientSpoc.findFirst({ where: { AND: [{ id }, await callScope(req)] }, select: { id: true } });
  if (!spoc) throw notFound("SPOC");
  const rows = await prisma.spocCallEvent.findMany({
    where: { spocId: id },
    orderBy: { occurredAt: "desc" },
    take: 200,
    select: {
      id: true, status: true, prevStatus: true, remarks: true, followUpAt: true, source: true, occurredAt: true,
      calledBy: USER,
      followUpTask: { select: { id: true, status: true, dueAt: true } },
    },
  });
  res.json({ success: true, data: rows.map((r) => ({ ...r, calledBy: who(r.calledBy) })) });
};

/** how many of MY call-priority SPOCs (previous working day) are not called yet — for the waiting alert */
export const callsWaitingFor = async (req: Request) => {
  const day = prevWorkingDay();
  const from = dayStart(day);
  const to = new Date(from.getTime() + 86_400_000);
  const rows = await prisma.campaignRecipient.findMany({
    where: {
      sentAt: { gte: from, lt: to },
      campaign: { channel: "EMAIL" },
      spoc: {
        AND: [listOf([req.user.id]), HAS_SALES, { OR: [{ lastCallAt: null }, { lastCallAt: { lt: from } }] }],
        phone: { not: null },
      },
    },
    select: { spocId: true, spoc: { select: { phone: true } } },
  });
  return new Set(rows.filter((r) => digits10(r.spoc.phone)).map((r) => r.spocId)).size;
};
