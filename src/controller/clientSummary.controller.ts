import type { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { swr } from "@/utils/swrCache";
import { listSpocsQuery, type ListSpocsQuery } from "@/validators/client.validators";
import { pageMeta } from "@/utils/pagination";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";

/**
 * CASPA "Summary" (view_spoc_csr_dashboard.php b2ispoc_handleSummary): the SPOC slice the
 * workspace filters picked, grouped by client. One row per client with its CASPA id,
 * assigned sales, state / base location, industry, CSR Spent Category, Authorised capital,
 * SPOC count, SPOCs with email / mobile / both, campaigns run and WhatsApp sent.
 *
 * CASPA hides Skilling / Placement / IT Expenses when its client table has no such column;
 * sift has not got that data yet, so those columns are left out the same way.
 */
const SORTS = [
  "clientId", "sales", "state", "baseLocation", "clientName", "industry", "category",
  "authorisedCapital", "itExpenses", "spocs", "withEmail", "withMobile", "withBoth", "campaigns", "whatsapp",
  "skilling", "placement",
] as const;

const base = listSpocsQuery.omit({ sortBy: true, sortDir: true, page: true, limit: true });
export const clientSummaryQuery = base.extend({
  sortBy: z.enum(SORTS).catch("spocs"),
  sortDir: z.enum(["asc", "desc"]).catch("desc"),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(500).default(50),
});
export const clientSummaryExportQuery = clientSummaryQuery.omit({ page: true, limit: true });
type SummaryQuery = z.infer<typeof clientSummaryExportQuery>;

const present = (field: "email" | "phone"): Prisma.ClientSpocWhereInput => ({
  AND: [{ [field]: { not: null } }, { [field]: { not: "" } }],
});

export interface SummaryRow {
  id: string;
  caspaId: number | null;
  name: string;
  sales: string[];
  state: string | null;
  baseLocation: string | null;
  industry: string | null;
  category: string | null;
  csrSpentRs: number | null;
  authorisedCapitalRs: number | null;
  authorisedCategory: string | null;
  itExpenses: string | null;
  skilling: number;
  placement: number;
  spocs: number;
  withEmail: number;
  withMobile: number;
  withBoth: number;
  campaigns: number;
  whatsapp: number;
}

const buildRows = async (req: Request, q: SummaryQuery) => {
  const where = await spocListWhere(req, { ...EMPTY_LIST_QUERY, ...q } as unknown as ListSpocsQuery);
  const count = (w?: Prisma.ClientSpocWhereInput) =>
    prisma.clientSpoc.groupBy({ by: ["clientId"], where: w ? { AND: [where, w] } : where, _count: { _all: true } });
  const [all, em, mob, both] = await Promise.all([
    count(),
    count(present("email")),
    count(present("phone")),
    count({ AND: [present("email"), present("phone")] }),
  ]);
  const ids = all.map((r) => r.clientId);
  if (!ids.length) return { rows: [] as SummaryRow[], totalSpocs: 0 };
  const map = (rs: typeof all) => new Map(rs.map((r) => [r.clientId, r._count._all]));
  const [emM, mobM, bothM] = [map(em), map(mob), map(both)];

  // campaigns / WhatsApp over every SPOC of the client the asker may see (CASPA
  // b2ispoc_attachClientCampaignCounts), not just the filtered ones
  const scoped = await prisma.clientSpoc.findMany({
    where: { AND: [await spocListWhere(req, EMPTY_LIST_QUERY), { clientId: { in: ids } }] },
    select: { id: true },
  });
  const spocIds = scoped.map((s) => s.id);
  const [clients, reach] = await Promise.all([
    prisma.client.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        name: true,
        legacyCaspaId: true,
        company: { select: { industry: { select: { label: true } }, category: { select: { label: true } } } },
        csr: {
          select: {
            latestSpentRs: true,
            caspaBaseLocation: true,
            authorisedCategory: true,
            itExpenses: true,
            skillingPrograms: true,
            placementPrograms: true,
          },
        },
        locations: {
          where: { isActive: true },
          orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
          take: 1,
          select: { state: true, city: true, district: true },
        },
        corporateFinancials: {
          where: { authorisedCapitalRs: { not: null } },
          orderBy: { fy: "desc" },
          take: 1,
          select: { authorisedCapitalRs: true },
        },
        assignments: { where: { endedAt: null, role: "SALES" }, select: { user: { select: { firstName: true, lastName: true } } } },
      },
    }),
    spocIds.length
      ? prisma.$queryRaw<{ id: string; camps: bigint; wa: bigint }[]>`
          SELECT s."clientId" AS id,
                 COUNT(DISTINCT r."campaignId") FILTER (WHERE c.channel = 'EMAIL') AS camps,
                 COUNT(*) FILTER (WHERE c.channel = 'WHATSAPP' AND r."sentAt" IS NOT NULL) AS wa
          FROM "CampaignRecipient" r
          JOIN "Campaign" c ON c.id = r."campaignId"
          JOIN "ClientSpoc" s ON s.id = r."spocId"
          WHERE r."spocId" = ANY(${spocIds})
          GROUP BY 1`
      : Promise.resolve([]),
  ]);
  const reachM = new Map(reach.map((r) => [r.id, { campaigns: Number(r.camps), whatsapp: Number(r.wa) }]));
  const byId = new Map(clients.map((c) => [c.id, c]));
  const rows: SummaryRow[] = all.map((g) => {
    const c = byId.get(g.clientId);
    const loc = c?.locations[0];
    return {
      id: g.clientId,
      caspaId: c?.legacyCaspaId ?? null,
      name: c?.name ?? "—",
      sales: (c?.assignments ?? []).map((a) => [a.user.firstName, a.user.lastName].filter(Boolean).join(" ")),
      state: loc?.state ?? null,
      // CASPA's own base_location text first; the main office city until it is migrated
      baseLocation: c?.csr?.caspaBaseLocation ?? loc?.city ?? loc?.district ?? null,
      industry: c?.company?.industry?.label ?? null,
      category: c?.company?.category?.label ?? null,
      csrSpentRs: c?.csr?.latestSpentRs != null ? Number(c.csr.latestSpentRs) : null,
      authorisedCapitalRs:
        c?.corporateFinancials[0]?.authorisedCapitalRs != null ? Number(c.corporateFinancials[0].authorisedCapitalRs) : null,
      authorisedCategory: c?.csr?.authorisedCategory ?? null,
      itExpenses: c?.csr?.itExpenses ?? null,
      skilling: Array.isArray(c?.csr?.skillingPrograms) ? c.csr.skillingPrograms.length : 0,
      placement: Array.isArray(c?.csr?.placementPrograms) ? c.csr.placementPrograms.length : 0,
      spocs: g._count._all,
      withEmail: emM.get(g.clientId) ?? 0,
      withMobile: mobM.get(g.clientId) ?? 0,
      withBoth: bothM.get(g.clientId) ?? 0,
      campaigns: reachM.get(g.clientId)?.campaigns ?? 0,
      whatsapp: reachM.get(g.clientId)?.whatsapp ?? 0,
    };
  });

  const key: Record<(typeof SORTS)[number], (r: SummaryRow) => string | number | null> = {
    clientId: (r) => r.caspaId,
    sales: (r) => r.sales.join(", ") || null,
    state: (r) => r.state,
    baseLocation: (r) => r.baseLocation,
    clientName: (r) => r.name,
    industry: (r) => r.industry,
    category: (r) => r.category,
    // CASPA keeps it as a rupee figure in text; sort it as a number when it is one
    authorisedCapital: (r) => {
      const n = r.authorisedCategory ? Number(r.authorisedCategory.replace(/[,\s]/g, "")) : NaN;
      return Number.isFinite(n) ? n : r.authorisedCapitalRs ?? r.authorisedCategory;
    },
    itExpenses: (r) => r.itExpenses,
    skilling: (r) => r.skilling,
    placement: (r) => r.placement,
    spocs: (r) => r.spocs,
    withEmail: (r) => r.withEmail,
    withMobile: (r) => r.withMobile,
    withBoth: (r) => r.withBoth,
    campaigns: (r) => r.campaigns,
    whatsapp: (r) => r.whatsapp,
  };
  const k = key[q.sortBy];
  const dir = q.sortDir === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    const x = k(a);
    const y = k(b);
    // blanks last whichever way it is sorted
    if (x == null || x === "") return y == null || y === "" ? a.name.localeCompare(b.name) : 1;
    if (y == null || y === "") return -1;
    const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
    return c === 0 ? a.name.localeCompare(b.name) : c * dir;
  });
  return { rows, totalSpocs: rows.reduce((n, r) => n + r.spocs, 0) };
};

let availCache: { at: number; v: { itExpenses: boolean; skilling: boolean; placement: boolean } } | null = null;
const available = async () => {
  if (availCache && Date.now() - availCache.at < 10 * 60_000) return availCache.v;
  const [it, sk, pl] = await Promise.all([
    prisma.clientCsr.count({ where: { itExpenses: { not: null } } }),
    prisma.clientCsr.count({ where: { skillingPrograms: { not: Prisma.DbNull } } }),
    prisma.clientCsr.count({ where: { placementPrograms: { not: Prisma.DbNull } } }),
  ]);
  availCache = { at: Date.now(), v: { itExpenses: it > 0, skilling: sk > 0, placement: pl > 0 } };
  return availCache.v;
};

export const clientSummary = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof clientSummaryQuery>;
  const { rows, totalSpocs } = await buildRows(req, q);
  const sum = (f: (r: SummaryRow) => number) => rows.reduce((n, r) => n + f(r), 0);
  res.json({
    success: true,
    data: {
      rows: rows.slice((q.page - 1) * q.limit, q.page * q.limit),
      totals: {
        clients: rows.length,
        spocs: totalSpocs,
        withEmail: sum((r) => r.withEmail),
        withMobile: sum((r) => r.withMobile),
        withBoth: sum((r) => r.withBoth),
        campaigns: sum((r) => r.campaigns),
        whatsapp: sum((r) => r.whatsapp),
        skilling: sum((r) => r.skilling),
        placement: sum((r) => r.placement),
      },
      // CASPA PROGRAM_AVAILABLE / capSel: a column shows only when there is data behind it
      available: await available(),
      meta: pageMeta(rows.length, q.page, q.limit),
    },
  });
};

/** CASPA "📥 Export Summary" — every row of the slice, in the table's order */
export const exportClientSummary = async (req: Request, res: Response) => {
  const q = req.validatedQuery as SummaryQuery;
  const { rows } = await buildRows(req, q);
  const cell = (v: unknown) => {
    const t = v == null ? "" : String(v);
    return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const head = [
    "Client ID", "Assigned Sales", "State", "Base Location", "Client Name", "Industry", "CSR Spent Category",
    "CSR Spent (Rs)", "Authorised Category", "Authorised Capital (Rs)", "IT Expenses", "SPOC Count", "With Email",
    "With Mobile", "Email & Mobile", "Campaigns", "WhatsApp", "Skilling", "Placement",
  ];
  const lines = rows.map((r) =>
    [
      r.caspaId, r.sales.join("; "), r.state, r.baseLocation, r.name, r.industry, r.category, r.csrSpentRs,
      r.authorisedCategory, r.authorisedCapitalRs, r.itExpenses, r.spocs, r.withEmail, r.withMobile, r.withBoth,
      r.campaigns, r.whatsapp, r.skilling, r.placement,
    ].map(cell).join(","),
  );
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="client-summary-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send("﻿" + [head.join(","), ...lines].join("\n"));
};

/**
 * CASPA's three breakdown cards (combined_spoc_dashboard.php b2ispoc_getStatsOnePass): the
 * filtered SPOC slice by client category, state or CSR category. Each row: SPOCs, Clients,
 * Camp C (clients with a SPOC in an email campaign), Camp S (SPOCs in an email campaign),
 * WA (SPOCs a WhatsApp went out to).
 */
export const breakdownQuery = base.extend({
  by: z.enum(["category", "state", "csrCategory"]).default("category"),
});

// Cached (stale-while-revalidate) — on the Everyone view the slice is ~300k SPOCs.
export const spocBreakdown = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof breakdownQuery>;
  // per user: the list filters carry "mine"-style options that resolve against whoever asks
  const key = `bd:${req.user.tenantId}:${req.user.id}:${JSON.stringify(q)}`;
  const { value } = await swr(key, () => computeBreakdown(req, q));
  res.json({ success: true, data: value });
};

async function computeBreakdown(req: Request, q: z.infer<typeof breakdownQuery>) {
  const where = await spocListWhere(req, { ...EMPTY_LIST_QUERY, ...q } as unknown as ListSpocsQuery);

  // The slice has to reach SQL. Shipping its ids costs ~45 s at 300k rows (fetch + send back), so
  // when nothing narrows it — an ALL-scope user on the plain Everyone view, the common heavy case —
  // the same set is written as a SQL condition instead. That is only trusted when its count matches
  // Prisma's count of the slice exactly; otherwise the id route below is taken, as before.
  const n = await prisma.clientSpoc.count({ where });
  if (!n) return [];
  let slice: Prisma.Sql | null = null;
  if (req.scope === "ALL") {
    const base = Prisma.sql`s."tenantId" = ${req.user.tenantId} AND s."isActive" = true AND c."deletedAt" IS NULL
      AND (s."dataFlag" IS NULL OR s."dataFlag" <> 'BOTH_WRONG')`;
    const [row] = await prisma.$queryRaw<{ k: number }[]>`
      SELECT count(*)::int AS k FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId" WHERE ${base}`;
    if (row?.k === n) slice = Prisma.sql`SELECT s.id FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId" WHERE ${base}`;
  }
  if (!slice) {
    const ids = (await prisma.clientSpoc.findMany({ where, select: { id: true } })).map((s) => s.id);
    if (!ids.length) return [];
    slice = Prisma.sql`SELECT DISTINCT unnest(${ids}::text[]) AS id`;
  }

  const dim =
    q.by === "category"
      ? Prisma.sql`COALESCE(l.id, '') AS key, COALESCE(NULLIF(btrim(l.label), ''), 'Uncategorised') AS label`
      : q.by === "state"
        ? Prisma.sql`COALESCE(NULLIF(btrim(s.state), ''), 'Not recorded') AS key, COALESCE(NULLIF(btrim(s.state), ''), 'Not recorded') AS label`
        : Prisma.sql`COALESCE(NULLIF(btrim(cs."caspaCsrCategory"), ''), 'N/A') AS key, COALESCE(NULLIF(btrim(cs."caspaCsrCategory"), ''), 'N/A') AS label`;

  const rows = await prisma.$queryRaw<
    { key: string; label: string; spocs: number; clients: number; campC: number; campS: number; wa: number }[]
  >`
    -- the slice as a joinable set: "s.id = ANY(<300k ids>)" is a linear scan of the array per row
    -- (minutes); unnest + join hashes it (well under a second)
    WITH f AS (${slice}),
    m AS (
      SELECT DISTINCT r."spocId" FROM "CampaignRecipient" r JOIN "Campaign" c ON c.id = r."campaignId"
       WHERE c.channel = 'EMAIL'
    ), w AS (
      SELECT DISTINCT r."spocId" FROM "CampaignRecipient" r JOIN "Campaign" c ON c.id = r."campaignId"
       WHERE c.channel = 'WHATSAPP' AND r."sentAt" IS NOT NULL
    )
    SELECT ${dim},
           COUNT(*)::int AS spocs,
           COUNT(DISTINCT s."clientId")::int AS clients,
           COUNT(DISTINCT s."clientId") FILTER (WHERE m."spocId" IS NOT NULL)::int AS "campC",
           COUNT(m."spocId")::int AS "campS",
           COUNT(w."spocId")::int AS wa
      FROM f JOIN "ClientSpoc" s ON s.id = f.id
      LEFT JOIN m ON m."spocId" = s.id
      LEFT JOIN w ON w."spocId" = s.id
      LEFT JOIN "ClientRegistration" reg ON reg."clientId" = s."clientId"
      LEFT JOIN "Lookup" l ON l.id = reg."categoryId"
      LEFT JOIN "ClientCsr" cs ON cs."clientId" = s."clientId"
     GROUP BY 1, 2
     ORDER BY 3 DESC`;
  return rows;
}
