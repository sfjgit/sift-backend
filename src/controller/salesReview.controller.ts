// SPOC Sales Review — CASPA csr_sales_report_taas.php ("SPOC Sales Review (Sales Status)", the usertype-8
// 📈 Sales Report pop-up). A pivot of sales person × SPOC sales status, plus the meetings and proposals each
// person created, the TaaS cards, and a list behind every number (CASPA's spoc_details_taas.php /
// spoc_meeting_details_taas.php drill pages).
//
// CASPA → sift:
//   s.updated_at (the period filter)  → ClientSpoc.workedAt (backfilled from it; updatedAt is bumped by imports)
//   s.sales_status1                    → salesStatus Lookup label, matched case-insensitively to the columns
//   call_status='Yes' + c_updated_at   → callConnected + callStatusAt ("Connected Calls")
//   assign_sales (else spoc_by)        → client's SALES assignees in view (else the handler)
//   category_1 (BU)                    → service line · tbl_csr.client_category → client category
//   tbl_spoc_meeting (added_by, inv_date, meeting_status, proposal_status) → WorkTask MEETING + MeetingDetail
//   employee status / manager          → User.isActive / reportingToId
// Who sees whom: sift's visibility scope, where CASPA used super admin / manager / lead designations; someone
// who sees only themselves gets CASPA's non-admin view (their own SPOCs, their own row).
// Not carried over: the B2I / B2G client types and their sub-filters (no B2I / B2G clients in sift), the
// "last working date ≥ 1 Nov 2025" rule for inactive staff (sift keeps no last working date), and the
// "file uploaded" condition on Proposal Submitted (meeting files were not migrated, so the status alone counts).

import { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { resolveScopeUserIds } from "@/services/scope.service";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DRILL_LIMIT = 1000;

/** CASPA's $status_cols, in its order */
export const SALES_COLS = [
  "New",
  "Attempting Contact",
  "Connected Calls",
  "Fresh Mail",
  "1st Follow UP",
  "2nd Follow Up",
  "Final Follow Up",
  "Wrong Contact Details",
  "In Discussion",
  "Closed Won",
  "Closed Lost",
] as const;
const STATUS_KEYS = SALES_COLS.filter((c) => c !== "Connected Calls").map((c) => c.toLowerCase());

const MEET = {
  planned: `md."meetingStatus" = 'Meeting Scheduled'`,
  planned_mql: `md."meetingStatus" = 'Meeting Scheduled-MQL'`,
  completed: `md."meetingStatus" = 'Completed'`,
  completed_mql: `md."meetingStatus" = 'Completed-MQL'`,
  proposal_discussion: `md."proposalStatus" = 'Proposal Discussion'`,
  proposal_submitted: `md."proposalStatus" = 'Proposal Submitted'`,
} as const;
type MeetKey = keyof typeof MEET;

const list = z.preprocess(
  (v) => (v === undefined || v === "" ? [] : (Array.isArray(v) ? v : [v]).flatMap((x) => String(x).split(",")).filter(Boolean)),
  z.array(z.string().max(80)).max(200),
);

export const salesReviewQuery = z.object({
  emp: z.enum(["active", "inactive"]).default("active"),
  period: z.enum(["all", "date", "month", "duration"]).default("all"),
  day: z.string().regex(DAY).optional(),
  month: z.coerce.number().int().min(1).max(12).optional(),
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  from: z.string().regex(DAY).optional(),
  to: z.string().regex(DAY).optional(),
  sales: list,
  manager: list,
  bu: list,
  st: list,
  ccat: list,
  // drill
  what: z.enum(["status", "meetings", "card"]).optional(),
  person: z.string().max(60).optional(), // user id, or empty = everyone in the report
  col: z.string().max(60).optional(), // a status column, "__conn", "__total"; a card: clients | total | updated | unupdated
  view: z.enum(Object.keys(MEET) as [MeetKey, ...MeetKey[]]).optional(),
});
type Q = z.infer<typeof salesReviewQuery>;

const ist = (col: string) => Prisma.raw(`(${col} AT TIME ZONE 'Asia/Kolkata')::date`);

/** CASPA's date filter (filter_type all / date / month / duration) on one column */
function period(q: Q, col: string): Prisma.Sql {
  const d = ist(col);
  const now = new Date(Date.now() + 5.5 * 3600_000);
  switch (q.period) {
    case "date":
      return Prisma.sql`${d} = ${q.day ?? now.toISOString().slice(0, 10)}::date`;
    case "month": {
      const y = q.year ?? now.getUTCFullYear();
      const m = q.month ?? now.getUTCMonth() + 1;
      return Prisma.sql`date_trunc('month', ${d}) = make_date(${y}::int, ${m}::int, 1)`;
    }
    case "duration":
      return Prisma.sql`${q.from ? Prisma.sql`${d} >= ${q.from}::date` : Prisma.sql`true`} AND ${q.to ? Prisma.sql`${d} <= ${q.to}::date` : Prisma.sql`true`}`;
    default:
      return Prisma.sql`true`;
  }
}

/** visible people, the SPOC owners the report covers, and the meeting creators it counts */
async function people(req: Request, q: Q) {
  const ids = await resolveScopeUserIds(req.user, req.scope!);
  const active = q.emp === "active";
  const tenant = req.user.tenantId;
  const inScope = ids ? Prisma.sql`AND u.id = ANY(${ids})` : Prisma.empty;
  // CASPA: a manager pick = the manager + everyone reporting to them; else the sales pick; else everyone visible
  const owners = q.manager.length
    ? Prisma.sql`SELECT u.id FROM "User" u WHERE u."tenantId" = ${tenant} ${inScope}
        AND (u.id = ANY(${q.manager}) OR (u."reportingToId" = ANY(${q.manager}) AND u."isActive" = ${active}))`
    : q.sales.length
      ? Prisma.sql`SELECT u.id FROM "User" u WHERE u."tenantId" = ${tenant} ${inScope} AND u.id = ANY(${q.sales})`
      : Prisma.sql`SELECT u.id FROM "User" u WHERE u."tenantId" = ${tenant} ${inScope} AND u."isActive" = ${active}`;
  const vis = Prisma.sql`SELECT u.id FROM "User" u WHERE u."tenantId" = ${tenant} ${inScope} AND u."isActive" = ${active}`;
  return { ids, wide: ids === null, active, owners, vis };
}

/**
 * the report's SPOCs, each with the people it counts for: the client's SALES assignees in view, else its handler.
 * `cards` = the TaaS card set (service line TaaS, no BU / status / period filter — CASPA's $cardSql)
 */
function spocsSql(req: Request, q: Q, p: Awaited<ReturnType<typeof people>>, cards = false) {
  const f: Prisma.Sql[] = [];
  if (cards) f.push(Prisma.sql`sl.code = 'TAAS'`);
  else {
    f.push(period(q, 's."workedAt"'));
    if (q.bu.length) f.push(Prisma.sql`upper(sl.code) = ANY(${q.bu.map((b) => b.toUpperCase())})`);
    if (q.st.length) f.push(Prisma.sql`s."salesStatusId" = ANY(${q.st})`);
  }
  if (q.ccat.length) f.push(Prisma.sql`co."categoryId" = ANY(${q.ccat})`);
  return Prisma.sql`
    SELECT s.id, s."clientId" client_id, s."handlerId" handler_id, lower(coalesce(ssl.label, '')) st,
      coalesce(ssl.label, '') st_label, s."callConnected" cc, s."callStatusAt" cat, s."workedAt" worked_at,
      coalesce(nullif(ARRAY(
        SELECT a."userId" FROM "ClientAssignment" a
        WHERE a."clientId" = s."clientId" AND a.role = 'SALES' AND a."endedAt" IS NULL AND a."userId" IN (${p.vis})
        ORDER BY a."userId"), '{}'), ARRAY[s."handlerId"]) persons
    FROM "ClientSpoc" s
    JOIN "Client" c ON c.id = s."clientId" AND c."deletedAt" IS NULL
    JOIN "User" h ON h.id = s."handlerId" AND h."isActive" = ${p.active}
    LEFT JOIN "Lookup" ssl ON ssl.id = s."salesStatusId"
    LEFT JOIN "ServiceLine" sl ON sl.id = s."serviceLineId"
    LEFT JOIN "ClientRegistration" co ON co."clientId" = c.id
    WHERE s."tenantId" = ${req.user.tenantId} AND s."isActive" = true AND s."handlerId" IN (${p.owners})
      AND ${Prisma.join(f, " AND ")}`;
}

/** CASPA's meeting query: meetings each person created (added_by), dated on the meeting date (inv_date) */
function meetingsSql(req: Request, q: Q, p: Awaited<ReturnType<typeof people>>) {
  const f: Prisma.Sql[] = [period(q, 't."dueAt"')];
  if (q.bu.length) f.push(Prisma.sql`upper(sl.code) = ANY(${q.bu.map((b) => b.toUpperCase())})`);
  if (q.ccat.length) f.push(Prisma.sql`co."categoryId" = ANY(${q.ccat})`);
  return Prisma.sql`
    FROM "WorkTask" t
    JOIN "MeetingDetail" md ON md."taskId" = t.id
    JOIN "ClientSpoc" s ON s.id = t."spocId"
    JOIN "Client" c ON c.id = s."clientId"
    LEFT JOIN "ServiceLine" sl ON sl.id = s."serviceLineId"
    LEFT JOIN "ClientRegistration" co ON co."clientId" = c.id
    WHERE t."tenantId" = ${req.user.tenantId} AND t.kind = 'MEETING' AND t."createdById" IN (${p.owners})
      AND ${Prisma.join(f, " AND ")}`;
}

const name = (a: string) => Prisma.raw(`trim(${a}."firstName" || ' ' || coalesce(${a}."lastName", ''))`);
const num = (v: unknown) => Number(v ?? 0);

// ── GET /sales-review
export const salesReview = async (req: Request, res: Response) => {
  const q = req.validatedQuery as Q;
  const p = await people(req, q);
  const conn = Prisma.sql`b.cc = true AND ${period(q, "b.cat")}`;

  const [statusRows, meetRows, cardRows, salesOpts, mgrOpts, stOpts, catOpts] = await Promise.all([
    prisma.$queryRaw<{ pid: string; k: string; n: bigint }[]>`
      WITH b AS (${spocsSql(req, q, p)})
      SELECT pid, b.st k, count(*) n FROM b, unnest(b.persons) pid WHERE b.st = ANY(${STATUS_KEYS}) GROUP BY 1, 2
      UNION ALL
      SELECT pid, '__conn', count(*) FROM b, unnest(b.persons) pid WHERE ${conn} GROUP BY 1`,
    prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT t."createdById" pid, ${Prisma.join(
        Object.entries(MEET).map(([k, w]) => Prisma.sql`count(*) FILTER (WHERE ${Prisma.raw(w)}) ${Prisma.raw(`"${k}"`)}`),
      )}
      ${meetingsSql(req, q, p)}
      GROUP BY 1`,
    prisma.$queryRaw<{ spocs: bigint; clients: bigint; updated: bigint }[]>`
      WITH b AS (${spocsSql(req, q, p, true)})
      SELECT count(*) spocs, count(DISTINCT b.client_id) clients,
        count(*) FILTER (WHERE (b.st NOT IN ('', 'new') OR EXISTS (SELECT 1 FROM "ClientNote" n WHERE n."spocId" = b.id))
                           AND ${period(q, "b.worked_at")}) updated
      FROM b`,
    // sales people to pick: visible people who own SPOCs, are assigned to clients as sales, or created meetings
    prisma.$queryRaw<{ id: string; label: string; mgr: string | null }[]>`
      SELECT u.id, ${name("u")} label, u."reportingToId" mgr FROM "User" u
      WHERE u.id IN (${p.vis}) AND (
        EXISTS (SELECT 1 FROM "ClientSpoc" s WHERE s."handlerId" = u.id)
        OR EXISTS (SELECT 1 FROM "ClientAssignment" a WHERE a."userId" = u.id AND a.role = 'SALES')
        OR EXISTS (SELECT 1 FROM "WorkTask" t WHERE t."createdById" = u.id AND t.kind = 'MEETING'))
      ORDER BY 2`,
    prisma.$queryRaw<{ id: string; label: string }[]>`
      SELECT DISTINCT m.id, ${name("m")} label FROM "User" u JOIN "User" m ON m.id = u."reportingToId"
      WHERE u.id IN (${p.vis}) AND m."isActive" = ${p.active} ORDER BY 2`,
    prisma.lookup.findMany({
      where: { type: "SALES_STATUS", isActive: true },
      select: { id: true, label: true },
      orderBy: { label: "asc" },
    }),
    prisma.lookup.findMany({
      where: { type: "CLIENT_CATEGORY", isActive: true },
      select: { id: true, label: true },
      orderBy: { label: "asc" },
    }),
  ]);

  // pivot, one row per person (CASPA $pivot); all-zero rows dropped, your own row kept if you see only yourself
  type Row = { id: string; counts: Record<string, number>; total: number; meet: Record<MeetKey, number> };
  const rows = new Map<string, Row>();
  const row = (id: string) => {
    let r = rows.get(id);
    if (!r) {
      r = { id, counts: {}, total: 0, meet: Object.fromEntries(Object.keys(MEET).map((k) => [k, 0])) as Row["meet"] };
      rows.set(id, r);
    }
    return r;
  };
  const colOf = (k: string) => (k === "__conn" ? "Connected Calls" : SALES_COLS.find((c) => c.toLowerCase() === k)!);
  for (const s of statusRows) {
    const r = row(s.pid);
    r.counts[colOf(s.k)] = num(s.n);
    r.total += num(s.n);
  }
  for (const m of meetRows) {
    const r = row(String(m.pid));
    for (const k of Object.keys(MEET) as MeetKey[]) r.meet[k] = num(m[k]);
  }
  if (p.ids && p.ids.length === 1) row(p.ids[0]!);
  const ids = [...rows.keys()];
  const names = new Map(
    (
      await prisma.user.findMany({
        where: { id: { in: ids } },
        select: { id: true, firstName: true, lastName: true, reportingTo: { select: { firstName: true, lastName: true } } },
      })
    ).map((u) => [
      u.id,
      {
        name: [u.firstName, u.lastName].filter(Boolean).join(" "),
        manager: u.reportingTo ? [u.reportingTo.firstName, u.reportingTo.lastName].filter(Boolean).join(" ") : "",
      },
    ]),
  );
  const out = [...rows.values()]
    .filter((r) => r.total > 0 || Object.values(r.meet).some(Boolean) || (p.ids?.length === 1 && r.id === p.ids[0]))
    .map((r) => ({ ...r, name: names.get(r.id)?.name ?? "Unknown", manager: names.get(r.id)?.manager ?? "" }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const grand = { counts: {} as Record<string, number>, total: 0, meet: {} as Record<string, number> };
  for (const r of out) {
    for (const [k, v] of Object.entries(r.counts)) grand.counts[k] = (grand.counts[k] ?? 0) + v;
    for (const [k, v] of Object.entries(r.meet)) grand.meet[k] = (grand.meet[k] ?? 0) + v;
    grand.total += r.total;
  }
  const c = cardRows[0];
  const cards = { clients: num(c?.clients), total: num(c?.spocs), updated: num(c?.updated) };

  res.json({
    success: true,
    data: {
      wide: p.wide,
      cols: SALES_COLS,
      rows: out,
      grand,
      cards: { ...cards, unupdated: Math.max(0, cards.total - cards.updated) },
      options: {
        sales: salesOpts.map(({ id, label }) => ({ id, label })),
        manager: mgrOpts,
        serviceLine: ["CSR", "KaaS", "TaaS"],
        salesStatus: stOpts,
        clientCategory: catOpts,
      },
    },
  });
};

// ── GET /sales-review/drill — the list behind a number
export const salesReviewDrill = async (req: Request, res: Response) => {
  const q = req.validatedQuery as Q;
  const p = await people(req, q);
  const person = q.person ? Prisma.sql`${q.person} = ANY(b.persons)` : Prisma.sql`true`;

  if (q.what === "meetings") {
    const w = MEET[q.view ?? "planned"];
    const who = q.person ? Prisma.sql`AND t."createdById" = ${q.person}` : Prisma.empty;
    const rows = await prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT t.id, t.title, t."dueAt" at, c.id client_id, c.name client, s.id spoc_id,
        trim(s."firstName" || ' ' || coalesce(s."lastName", '')) spoc, coalesce(s.designation, '') designation,
        md."meetingStatus" meeting_status, md."proposalStatus" proposal_status, md."proposalAmountRs" amount,
        (SELECT ${name("cb")} FROM "User" cb WHERE cb.id = t."createdById") created_by,
        CASE sl.code WHEN 'KAAS' THEN 'KaaS' WHEN 'TAAS' THEN 'TaaS' ELSE coalesce(sl.code, '') END sl,
        count(*) OVER () total
      ${meetingsSql(req, q, p)} AND ${Prisma.raw(w)} ${who}
      ORDER BY t."dueAt" DESC NULLS LAST LIMIT ${DRILL_LIMIT}`;
    res.json({ success: true, data: { kind: "meetings", total: num(rows[0]?.total), rows: rows.map(({ total, ...r }) => (void total, r)) } });
    return;
  }

  const card = q.what === "card";
  const col = q.col ?? "__total";
  let w: Prisma.Sql;
  if (card) {
    const worked = Prisma.sql`(b.st NOT IN ('', 'new') OR EXISTS (SELECT 1 FROM "ClientNote" n WHERE n."spocId" = b.id)) AND ${period(q, "b.worked_at")}`;
    w = col === "updated" ? worked : col === "unupdated" ? Prisma.sql`NOT (${worked})` : Prisma.sql`true`;
  } else {
    const conn = Prisma.sql`(b.cc = true AND ${period(q, "b.cat")})`;
    w =
      col === "__conn"
        ? conn
        : col === "__total"
          ? Prisma.sql`(b.st = ANY(${STATUS_KEYS}) OR ${conn})`
          : Prisma.sql`b.st = ${col.toLowerCase()}`;
  }
  const where = card ? w : Prisma.sql`${w} AND ${person}`;

  if (card && col === "clients") {
    const rows = await prisma.$queryRaw<Record<string, unknown>[]>`
      WITH b AS (${spocsSql(req, q, p, true)})
      SELECT c.id client_id, c.name client, count(*)::int spocs, count(*) OVER () total
      FROM b JOIN "Client" c ON c.id = b.client_id GROUP BY c.id, c.name ORDER BY c.name LIMIT ${DRILL_LIMIT}`;
    res.json({ success: true, data: { kind: "clients", total: num(rows[0]?.total), rows: rows.map(({ total, ...r }) => (void total, r)) } });
    return;
  }

  const rows = await prisma.$queryRaw<Record<string, unknown>[]>`
    WITH b AS (${spocsSql(req, q, p, card)})
    SELECT b.id, b.client_id, c.name client, trim(s."firstName" || ' ' || coalesce(s."lastName", '')) spoc,
      coalesce(s.designation, '') designation, coalesce(s.phone, '') phone, coalesce(s.email, '') email,
      b.st_label sales_status, s."callStatus"::text call_status, b.cc connected, b.cat call_at, b.worked_at,
      ${name("h")} added_by,
      (SELECT string_agg(${name("u")}, ', ' ORDER BY u."firstName") FROM "User" u WHERE u.id = ANY(b.persons)) counted_for,
      CASE sl.code WHEN 'KAAS' THEN 'KaaS' WHEN 'TAAS' THEN 'TaaS' ELSE coalesce(sl.code, '') END sl,
      count(*) OVER () total
    FROM b JOIN "ClientSpoc" s ON s.id = b.id JOIN "Client" c ON c.id = b.client_id JOIN "User" h ON h.id = b.handler_id
    LEFT JOIN "ServiceLine" sl ON sl.id = s."serviceLineId"
    WHERE ${where}
    ORDER BY b.worked_at DESC NULLS LAST, c.name LIMIT ${DRILL_LIMIT}`;
  res.json({ success: true, data: { kind: "spocs", total: num(rows[0]?.total), rows: rows.map(({ total, ...r }) => (void total, r)) } });
};
