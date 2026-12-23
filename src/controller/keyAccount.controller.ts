// File: keyAccount.controller.ts
// Path: src/controller/keyAccount.controller.ts
//
// Key accounts — the clients and the people someone has put their name against (the star on a
// client or a SPOC). The star itself is set elsewhere (sales marks); this is the page that
// reads them back with what they are actually worth:
//
//   GET /key-accounts?of=clients   one row per starred client: who holds it, its SPOCs, its
//                                  open work, meetings held, next meeting, revenue, proposals
//   GET /key-accounts?of=spocs     one row per starred person
//   GET /key-accounts/stats
//
// The money columns are a roll-up of that client's meetings. They only exist because meeting
// revenue stopped being free text on 10 Dec 2026 — before that there was nothing to add up.

import { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { clientScopeWhere, getReportingLineIds, spocScopeWhere } from "@/services/scope.service";
import { pageMeta, toSkipTake } from "@/utils/pagination";

const PERSON = { id: true, firstName: true, lastName: true } as const;

export const keyAccountQuery = z.object({
  of: z.enum(["clients", "spocs"]).default("clients"),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  search: z.string().trim().max(200).optional(),
  /** whose key accounts — mine, my team's, or every one I may see */
  owner: z.enum(["me", "team", "all"]).default("all"),
  businessUnitId: z.string().uuid().optional(),
  serviceLineId: z.string().uuid().optional(),
  sortBy: z.enum(["name", "revenue", "nextMeeting", "lastActivity"]).default("name"),
  sortDir: z.enum(["asc", "desc"]).default("asc"),
  // CASPA's time filter (All Time / Date / Month / Duration): the UI resolves the pick to a
  // window and sends the bounds. Absent = all time.
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});
export type KeyAccountQuery = z.infer<typeof keyAccountQuery>;

const holderIds = async (req: Request, owner: KeyAccountQuery["owner"]) =>
  owner === "me" ? [req.user.id] : owner === "team" ? await getReportingLineIds(req.user.id) : null;

/** meetings rolled up per client: money, how many were held, when the next one is */
async function meetingRollup(clientIds: string[]) {
  const empty = () => ({
    meetingsHeld: 0,
    meetingsOpen: 0,
    nextMeetingAt: null as Date | null,
    revenueRs: 0,
    proposalRs: 0,
    // how many proposals went out of this account, ever — the MOM's "proposals shared"
    // card. A count, not an amount: a lost proposal was still shared.
    proposalsShared: 0,
  });
  const out = new Map<string, ReturnType<typeof empty>>();
  if (!clientIds.length) return out;

  const now = new Date();
  const rows = await prisma.workTask.findMany({
    where: { kind: "MEETING", clientId: { in: clientIds } },
    select: {
      clientId: true,
      status: true,
      dueAt: true,
      meeting: {
        select: { revenueAmountRs: true, proposalAmountRs: true, proposalStatus: true },
      },
    },
  });

  for (const r of rows) {
    const acc = out.get(r.clientId) ?? empty();
    if (r.status === "DONE") acc.meetingsHeld += 1;
    else {
      acc.meetingsOpen += 1;
      if (r.dueAt && r.dueAt >= now && (!acc.nextMeetingAt || r.dueAt < acc.nextMeetingAt))
        acc.nextMeetingAt = r.dueAt;
    }
    acc.revenueRs += Number(r.meeting?.revenueAmountRs ?? 0);
    // CASPA tracks a proposal by its status, not a separate amount — a meeting with a
    // proposalStatus is a proposal shared, and the money on it is this meeting's revenue.
    const ps = (r.meeting?.proposalStatus ?? "").trim();
    if (ps) {
      acc.proposalsShared += 1;
      // what is still on the table — a lost / completed / closed proposal is not outstanding
      if (!/lost|completed|closed/i.test(ps))
        acc.proposalRs += Number(r.meeting?.revenueAmountRs ?? 0);
    }
    out.set(r.clientId, acc);
  }
  return out;
}

// ── GET /key-accounts?of=clients
async function listClients(req: Request, q: KeyAccountQuery, res: Response) {
  const owners = await holderIds(req, q.owner);
  const where: Prisma.ClientWhereInput = {
    deletedAt: null,
    ...(await clientScopeWhere(req.user, req.scope!)),
    keyAccounts: owners ? { some: { userId: { in: owners } } } : { some: {} },
    ...(q.businessUnitId && { businessUnitId: q.businessUnitId }),
    ...(q.serviceLineId && { serviceLines: { some: { serviceLineId: q.serviceLineId } } }),
    ...(q.search && { name: { contains: q.search, mode: "insensitive" } }),
  };

  const [total, clients] = await Promise.all([
    prisma.client.count({ where }),
    prisma.client.findMany({
      where,
      select: {
        id: true,
        name: true,
        entityType: true,
        status: true,
        website: true,
        updatedAt: true,
        businessUnit: { select: { id: true, name: true, code: true } },
        serviceLines: { select: { serviceLine: { select: { id: true, name: true, code: true } } } },
        keyAccounts: { select: { createdAt: true, user: { select: PERSON } } },
        assignments: { where: { endedAt: null }, select: { user: { select: PERSON } } },
        _count: { select: { spocs: { where: { isActive: true } } } },
      },
      orderBy: q.sortBy === "lastActivity" ? { updatedAt: q.sortDir } : { name: q.sortDir },
      ...toSkipTake(q),
    }),
  ]);

  const roll = await meetingRollup(clients.map((c) => c.id));
  const data = clients.map((c) => ({
    ...c,
    serviceLines: c.serviceLines.map((s) => s.serviceLine),
    holders: c.keyAccounts.map((k) => k.user),
    heldSince: c.keyAccounts.reduce<Date | null>(
      (a, k) => (!a || k.createdAt < a ? k.createdAt : a),
      null,
    ),
    spocCount: c._count.spocs,
    ...(roll.get(c.id) ?? {
      meetingsHeld: 0,
      meetingsOpen: 0,
      nextMeetingAt: null,
      revenueRs: 0,
      proposalRs: 0,
    }),
  }));

  // money and next-meeting are rolled up after the page is read, so they sort here
  if (q.sortBy === "revenue")
    data.sort((a, b) => (q.sortDir === "asc" ? a.revenueRs - b.revenueRs : b.revenueRs - a.revenueRs));
  if (q.sortBy === "nextMeeting")
    data.sort((a, b) => {
      const x = a.nextMeetingAt?.getTime() ?? Infinity;
      const y = b.nextMeetingAt?.getTime() ?? Infinity;
      return q.sortDir === "asc" ? x - y : y - x;
    });

  res.json({ success: true, data, meta: pageMeta(total, q.page, q.limit) });
}

// ── GET /key-accounts?of=spocs
async function listSpocs(req: Request, q: KeyAccountQuery, res: Response) {
  const owners = await holderIds(req, q.owner);
  const where: Prisma.ClientSpocWhereInput = {
    ...(await spocScopeWhere(req.user, req.scope!)),
    client: { deletedAt: null },
    keyAccountUserId: owners ? { in: owners } : { not: null },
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
  };

  const [total, rows] = await Promise.all([
    prisma.clientSpoc.count({ where }),
    prisma.clientSpoc.findMany({
      where,
      select: {
        id: true,
        firstName: true,
        lastName: true,
        designation: true,
        email: true,
        phone: true,
        isPrimary: true,
        isActive: true,
        updatedAt: true,
        keyAccountUser: { select: PERSON },
        handler: { select: PERSON },
        salesStatus: { select: { id: true, label: true } },
        businessUnit: { select: { id: true, name: true, code: true } },
        serviceLine: { select: { id: true, name: true, code: true } },
        client: { select: { id: true, name: true } },
        _count: { select: { tasks: true } },
      },
      orderBy: q.sortBy === "lastActivity" ? { updatedAt: q.sortDir } : [{ firstName: q.sortDir }],
      ...toSkipTake(q),
    }),
  ]);

  res.json({ success: true, data: rows, meta: pageMeta(total, q.page, q.limit) });
}

export const listKeyAccounts = async (req: Request, res: Response) => {
  const q = req.validatedQuery as KeyAccountQuery;
  return q.of === "spocs" ? listSpocs(req, q, res) : listClients(req, q, res);
};

// ── GET /key-accounts/analytics
// CASPA's dashboard_key_account, as data: a funnel and the per-tab breakdowns that feed the
// Clients / SPOCs / Meetings / Proposals / Key Account SPOCs charts. One scope resolution, then
// the breakdowns run in parallel — Neon is ~200ms away, so parallel is ~one round trip, not nine.
export const keyAccountAnalytics = async (req: Request, res: Response) => {
  const q = req.validatedQuery as KeyAccountQuery;
  const owners = await holderIds(req, q.owner);
  const scope = await clientScopeWhere(req.user, req.scope!);

  const clientWhere: Prisma.ClientWhereInput = {
    deletedAt: null,
    ...scope,
    ...(q.businessUnitId ? { businessUnitId: q.businessUnitId } : {}),
    keyAccounts: owners ? { some: { userId: { in: owners } } } : { some: {} },
  };
  const idRows = await prisma.client.findMany({ where: clientWhere, select: { id: true } });
  const ids = idRows.map((c) => c.id);

  // nothing starred yet → every chart is empty, but the shape is still returned so the page renders
  if (!ids.length) {
    res.json({ success: true, data: emptyAnalytics() });
    return;
  }

  const idSql = Prisma.join(ids);
  // the time window applies to things that happen in time (meetings, proposals, "updated"),
  // never to the client/SPOC rosters themselves — a key account is a key account all year
  const since = q.from ?? null;
  const until = q.to ?? null;
  const dueWindow =
    since || until
      ? Prisma.sql`AND t."dueAt" >= ${since ?? new Date(0)} AND t."dueAt" <= ${until ?? new Date(8.64e15)}`
      : Prisma.empty;

  const [
    clientsByCategory,
    clientsUpdated,
    spocsByCategory,
    spocCoverage,
    meetingOutcomes,
    meetingsOverTime,
    proposalValue,
    kaOwnership,
    funnelRow,
  ] = await Promise.all([
    // Clients tab — by client category
    prisma.$queryRaw<Row[]>`
      SELECT COALESCE(NULLIF(btrim(l.label), ''), 'Uncategorised') AS label, COUNT(*)::int AS value
        FROM "Client" c
        LEFT JOIN "ClientRegistration" r ON r."clientId" = c.id
        LEFT JOIN "Lookup" l ON l.id = r."categoryId"
       WHERE c.id IN (${idSql}) GROUP BY 1 ORDER BY 2 DESC`,
    // Clients tab — updated vs not (touched inside the window, or ever if no window)
    prisma.$queryRaw<Row[]>`
      SELECT CASE WHEN c."updatedAt" >= ${since ?? new Date(0)} THEN 'Updated' ELSE 'Not updated' END AS label,
             COUNT(*)::int AS value
        FROM "Client" c WHERE c.id IN (${idSql}) GROUP BY 1`,
    // SPOCs tab — by client category
    prisma.$queryRaw<Row[]>`
      SELECT COALESCE(NULLIF(btrim(l.label), ''), 'Uncategorised') AS label, COUNT(*)::int AS value
        FROM "ClientSpoc" s
        LEFT JOIN "ClientRegistration" r ON r."clientId" = s."clientId"
        LEFT JOIN "Lookup" l ON l.id = r."categoryId"
       WHERE s."clientId" IN (${idSql}) GROUP BY 1 ORDER BY 2 DESC`,
    // SPOCs tab — reachability
    prisma.$queryRaw<Row[]>`
      SELECT
        COUNT(*) FILTER (WHERE email <> '' AND phone <> '')::int AS both,
        COUNT(*) FILTER (WHERE email <> '' AND phone = '')::int AS email_only,
        COUNT(*) FILTER (WHERE email = '' AND phone <> '')::int AS phone_only,
        COUNT(*) FILTER (WHERE email = '' AND phone = '')::int AS neither
        FROM (SELECT COALESCE(email,'') AS email, COALESCE(phone,'') AS phone
                FROM "ClientSpoc" WHERE "clientId" IN (${idSql})) x`,
    // Meetings & Proposals tabs — outcome by proposal status
    prisma.$queryRaw<Row[]>`
      SELECT COALESCE(NULLIF(btrim(m."proposalStatus"), ''), 'No proposal') AS label, COUNT(*)::int AS value
        FROM "WorkTask" t JOIN "MeetingDetail" m ON m."taskId" = t.id
       WHERE t.kind = 'MEETING' AND t."clientId" IN (${idSql}) ${dueWindow}
       GROUP BY 1 ORDER BY 2 DESC`,
    // Meetings tab — held over time (by month)
    prisma.$queryRaw<Row[]>`
      SELECT to_char(date_trunc('month', t."dueAt"), 'YYYY-MM') AS label, COUNT(*)::int AS value
        FROM "WorkTask" t
       WHERE t.kind = 'MEETING' AND t."clientId" IN (${idSql}) AND t."dueAt" IS NOT NULL ${dueWindow}
       GROUP BY 1 ORDER BY 1 ASC`,
    // Proposals tab — revenue on the table by proposal status (CASPA keeps the money on
    // the meeting, not a separate proposal amount)
    prisma.$queryRaw<Row[]>`
      SELECT btrim(m."proposalStatus") AS label,
             COALESCE(SUM(m."revenueAmountRs"), 0)::float8 AS value
        FROM "WorkTask" t JOIN "MeetingDetail" m ON m."taskId" = t.id
       WHERE t.kind = 'MEETING' AND t."clientId" IN (${idSql})
         AND NULLIF(btrim(m."proposalStatus"), '') IS NOT NULL ${dueWindow}
       GROUP BY 1 ORDER BY 2 DESC`,
    // Key Account SPOCs tab — do the starred SPOCs have a sales owner?
    prisma.$queryRaw<Row[]>`
      SELECT CASE WHEN "handlerId" IS NULL THEN 'No sales owner' ELSE 'Has sales owner' END AS label,
             COUNT(*)::int AS value
        FROM "ClientSpoc"
       WHERE "clientId" IN (${idSql}) AND "keyAccountUserId" IS NOT NULL
       GROUP BY 1`,
    // the funnel: Clients → SPOCs → Meetings → Proposals → Closed
    prisma.$queryRaw<FunnelRow[]>`
      SELECT
        (SELECT COUNT(*) FROM "Client" WHERE id IN (${idSql}))::int AS clients,
        (SELECT COUNT(*) FROM "ClientSpoc" WHERE "clientId" IN (${idSql}))::int AS spocs,
        (SELECT COUNT(*) FROM "WorkTask" t WHERE t.kind = 'MEETING' AND t."clientId" IN (${idSql}) ${dueWindow})::int AS meetings,
        (SELECT COUNT(*) FROM "WorkTask" t JOIN "MeetingDetail" m ON m."taskId" = t.id
           WHERE t.kind = 'MEETING' AND t."clientId" IN (${idSql})
             AND NULLIF(btrim(m."proposalStatus"), '') IS NOT NULL ${dueWindow})::int AS proposals,
        (SELECT COUNT(*) FROM "WorkTask" t JOIN "MeetingDetail" m ON m."taskId" = t.id
           WHERE t.kind = 'MEETING' AND t."clientId" IN (${idSql}) ${dueWindow}
             AND (m."proposalStatus" ILIKE '%deal closed%' OR m."proposalStatus" ILIKE '%completed%'))::int AS closed`,
  ]);

  const cov = spocCoverage[0] as unknown as Coverage | undefined;
  const f = funnelRow[0] as unknown as FunnelRow | undefined;
  void since;
  void until;

  res.json({
    success: true,
    data: {
      funnel: {
        clients: f?.clients ?? 0,
        spocs: f?.spocs ?? 0,
        meetings: f?.meetings ?? 0,
        proposals: f?.proposals ?? 0,
        closed: f?.closed ?? 0,
      },
      clients: {
        byCategory: clientsByCategory,
        updated: clientsUpdated,
      },
      spocs: {
        byCategory: spocsByCategory,
        coverage: [
          { label: "Email & mobile", value: cov?.both ?? 0 },
          { label: "Email only", value: cov?.email_only ?? 0 },
          { label: "Mobile only", value: cov?.phone_only ?? 0 },
          { label: "Neither", value: cov?.neither ?? 0 },
        ],
      },
      meetings: { outcomes: meetingOutcomes, overTime: meetingsOverTime },
      proposals: { byStatus: meetingOutcomes, value: proposalValue },
      kaSpocs: { ownership: kaOwnership },
    },
  });
};

interface Row { label: string; value: number }
interface FunnelRow { clients: number; spocs: number; meetings: number; proposals: number; closed: number }
interface Coverage { both: number; email_only: number; phone_only: number; neither: number }
const emptyAnalytics = () => ({
  funnel: { clients: 0, spocs: 0, meetings: 0, proposals: 0, closed: 0 },
  clients: { byCategory: [] as Row[], updated: [] as Row[] },
  spocs: { byCategory: [] as Row[], coverage: [] as Row[] },
  meetings: { outcomes: [] as Row[], overTime: [] as Row[] },
  proposals: { byStatus: [] as Row[], value: [] as Row[] },
  kaSpocs: { ownership: [] as Row[] },
});

// ── GET /key-accounts/stats
export const keyAccountStats = async (req: Request, res: Response) => {
  const q = req.validatedQuery as KeyAccountQuery;
  const owners = await holderIds(req, q.owner);
  const scope = await clientScopeWhere(req.user, req.scope!);

  const clientWhere: Prisma.ClientWhereInput = {
    deletedAt: null,
    ...scope,
    keyAccounts: owners ? { some: { userId: { in: owners } } } : { some: {} },
  };
  const [clients, spocs, ids] = await Promise.all([
    prisma.client.count({ where: clientWhere }),
    prisma.clientSpoc.count({
      where: {
        ...(await spocScopeWhere(req.user, req.scope!)),
        client: { deletedAt: null },
        keyAccountUserId: owners ? { in: owners } : { not: null },
      },
    }),
    prisma.client.findMany({ where: clientWhere, select: { id: true } }),
  ]);

  // every SPOC under the key-account clients, not only the ones themselves starred — the MOM's
  // "total spots" card, which sits beside "key account spots" (the starred count above)
  const totalSpocs = ids.length
    ? await prisma.clientSpoc.count({
        where: { client: { deletedAt: null }, clientId: { in: ids.map((c) => c.id) } },
      })
    : 0;

  const roll = await meetingRollup(ids.map((c) => c.id));
  let revenueRs = 0;
  let proposalRs = 0;
  let meetingsOpen = 0;
  let meetingsHeld = 0;
  let proposalsShared = 0;
  let noNextMeeting = 0;
  for (const c of ids) {
    const r = roll.get(c.id);
    revenueRs += r?.revenueRs ?? 0;
    proposalRs += r?.proposalRs ?? 0;
    meetingsOpen += r?.meetingsOpen ?? 0;
    meetingsHeld += r?.meetingsHeld ?? 0;
    proposalsShared += r?.proposalsShared ?? 0;
    // an account nobody has booked anything with is the one worth seeing
    if (!r?.nextMeetingAt) noNextMeeting += 1;
  }

  res.json({
    success: true,
    data: {
      clients,
      spocs,
      totalSpocs,
      meetingsHeld,
      proposalsShared,
      revenueRs,
      proposalRs,
      meetingsOpen,
      noNextMeeting,
    },
  });
};
