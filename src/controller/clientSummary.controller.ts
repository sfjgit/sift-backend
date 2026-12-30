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

type SortKey = (typeof SORTS)[number];
/** these are answered by the counts themselves; any other order needs that one column of every client in the slice */
const COUNT_SORTS = ["spocs", "withEmail", "withMobile", "withBoth", "campaigns", "whatsapp", "skilling", "placement"] as const;
const isCount = (k: SortKey): k is (typeof COUNT_SORTS)[number] => (COUNT_SORTS as readonly string[]).includes(k);

/** one client of the slice with its counts — the part of a row that needs the whole slice */
interface BaseRow {
  id: string;
  spocs: number;
  withEmail: number;
  withMobile: number;
  withBoth: number;
  campaigns: number;
  whatsapp: number;
  skilling: number;
  placement: number;
}

type Reach = { id: string; camps: number; wa: number };
const REACH_COLS = Prisma.sql`
  s."clientId" AS id,
  COUNT(DISTINCT r."campaignId") FILTER (WHERE c.channel = 'EMAIL')::int AS camps,
  COUNT(*) FILTER (WHERE c.channel = 'WHATSAPP' AND r."sentAt" IS NOT NULL)::int AS wa`;

/**
 * Campaigns / WhatsApp per client, over every SPOC the asker may see (CASPA b2ispoc_attachClientCampaignCounts),
 * not just the filtered ones. Read from the messages: a few thousand people were ever written to, so this is far
 * smaller than the slice, and no list of clients has to travel to the database.
 */
const reachOf = async (req: Request): Promise<Reach[]> => {
  let only = Prisma.sql`s."tenantId" = ${req.user.tenantId}`;
  if (req.scope !== "ALL") {
    const seen = await prisma.clientSpoc.findMany({
      where: { AND: [await spocListWhere(req, EMPTY_LIST_QUERY), { campaignRecipients: { some: {} } }] },
      select: { id: true },
    });
    if (!seen.length) return [];
    only = Prisma.sql`r."spocId" = ANY(${seen.map((x) => x.id)}::text[])`;
  }
  return prisma.$queryRaw<Reach[]>`
    SELECT ${REACH_COLS}
    FROM "CampaignRecipient" r
    JOIN "Campaign" c ON c.id = r."campaignId"
    JOIN "ClientSpoc" s ON s.id = r."spocId"
    WHERE ${only}
    GROUP BY 1`;
};

type Value = string | number | null;
/** where each column to sort by is kept: the same places the rows read it from (loadClients) */
const COLUMN: Record<Exclude<SortKey, (typeof COUNT_SORTS)[number]>, Prisma.Sql> = {
  clientName: Prisma.sql`c.name`,
  clientId: Prisma.sql`c."legacyCaspaId"`,
  sales: Prisma.sql`(SELECT string_agg(concat_ws(' ', nullif(u."firstName", ''), nullif(u."lastName", '')), ', ' ORDER BY a."assignedAt", a.id)
    FROM "ClientAssignment" a JOIN "User" u ON u.id = a."userId" WHERE a."clientId" = c.id AND a."endedAt" IS NULL AND a.role = 'SALES')`,
  state: Prisma.sql`(SELECT l.state FROM "ClientLocation" l WHERE l."clientId" = c.id AND l."isActive" ORDER BY l."isPrimary" DESC, l."createdAt" LIMIT 1)`,
  baseLocation: Prisma.sql`coalesce((SELECT x."caspaBaseLocation" FROM "ClientCsr" x WHERE x."clientId" = c.id),
    (SELECT coalesce(l.city, l.district) FROM "ClientLocation" l WHERE l."clientId" = c.id AND l."isActive" ORDER BY l."isPrimary" DESC, l."createdAt" LIMIT 1))`,
  industry: Prisma.sql`(SELECT k.label FROM "ClientRegistration" r JOIN "Lookup" k ON k.id = r."industryId" WHERE r."clientId" = c.id)`,
  category: Prisma.sql`(SELECT k.label FROM "ClientRegistration" r JOIN "Lookup" k ON k.id = r."categoryId" WHERE r."clientId" = c.id)`,
  // CASPA keeps a rupee figure as text; without one, the latest authorised capital on file
  authorisedCapital: Prisma.sql`coalesce(nullif((SELECT x."authorisedCategory" FROM "ClientCsr" x WHERE x."clientId" = c.id), ''),
    (SELECT f."authorisedCapitalRs"::text FROM "ClientCorporateFinancial" f WHERE f."clientId" = c.id AND f."authorisedCapitalRs" IS NOT NULL ORDER BY f.fy DESC LIMIT 1))`,
  itExpenses: Prisma.sql`(SELECT x."itExpenses" FROM "ClientCsr" x WHERE x."clientId" = c.id)`,
};
const FEW = 5000;

/** one column of these clients, blanks left out. A large slice reads it for the whole book, kept two minutes like the counts. */
const columnOf = async (tenantId: string, key: keyof typeof COLUMN, ids: string[]): Promise<Map<string, Value>> => {
  const load = async (which: Prisma.Sql) => {
    const rows = await prisma.$queryRaw<{ id: string; v: Value }[]>`
      SELECT id, v FROM (SELECT c.id, ${COLUMN[key]} AS v FROM "Client" c WHERE ${which}) t WHERE v IS NOT NULL`;
    return new Map(
      rows.map((r) => {
        const n = key === "authorisedCapital" ? Number(String(r.v).replace(/[,\s]/g, "")) : NaN;
        return [r.id, Number.isFinite(n) ? n : r.v];
      }),
    );
  };
  if (ids.length <= FEW) return load(Prisma.sql`c.id = ANY(${ids}::text[])`);
  return (await swr(`cs-col:${tenantId}:${key}`, () => load(Prisma.sql`c."tenantId" = ${tenantId} AND c."deletedAt" IS NULL`))).value;
};

/**
 * The slice in order: by the column, blanks last whichever way, equal ones by name. With a window only the clients that
 * tie inside it have their names read (sorting by SPOCs, a page has a handful; the rest of the order never shows).
 */
const inOrder = async (tenantId: string, base: BaseRow[], q: SummaryQuery, window?: { from: number; to: number }): Promise<BaseRow[]> => {
  const key = q.sortBy;
  const dir = q.sortDir === "asc" ? 1 : -1;
  const column = isCount(key) ? null : await columnOf(tenantId, key, base.map((b) => b.id));
  const valueOf = (b: BaseRow): Value => (isCount(key) ? b[key] : (column!.get(b.id) ?? null));
  const byValue = (x: Value, y: Value) => {
    if (x == null || x === "") return y == null || y === "" ? 0 : 1;
    if (y == null || y === "") return -1;
    return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))) * dir;
  };
  const list = base.map((b) => ({ b, v: valueOf(b) })).sort((a, z) => byValue(a.v, z.v));
  // stretch the window to whole groups of equal values, then put just those by name
  let from = Math.min(window?.from ?? 0, list.length);
  let to = Math.min(window?.to ?? list.length, list.length);
  if (from >= to) return list.map((x) => x.b);
  while (from > 0 && byValue(list[from - 1]!.v, list[from]!.v) === 0) from--;
  while (to < list.length && byValue(list[to - 1]!.v, list[to]!.v) === 0) to++;
  const part = list.slice(from, to);
  const names = await columnOf(tenantId, "clientName", part.map((x) => x.b.id));
  const name = (b: BaseRow) => String(names.get(b.id) ?? "");
  part.sort((a, z) => byValue(a.v, z.v) || name(a.b).localeCompare(name(z.b)) || (a.b.id < z.b.id ? -1 : 1));
  return [...list.slice(0, from), ...part, ...list.slice(to)].map((x) => x.b);
};

/** every client of the slice with its counts */
const computeBase = async (req: Request, q: SummaryQuery): Promise<BaseRow[]> => {
  const where = await spocListWhere(req, { ...EMPTY_LIST_QUERY, ...q } as unknown as ListSpocsQuery);
  const count = (w: Prisma.ClientSpocWhereInput) =>
    prisma.clientSpoc.groupBy({ by: ["clientId"], where: { AND: [where, w] }, _count: { _all: true } });
  const [all, both, emptyMail, emptyPhone, reach, progs] = await Promise.all([
    // one pass: SPOCs, and those whose e-mail / mobile is not NULL …
    prisma.clientSpoc.groupBy({ by: ["clientId"], where, _count: { _all: true, email: true, phone: true } }),
    count({ AND: [present("email"), present("phone")] }),
    // … less the few that hold an empty text instead
    count({ email: "" }),
    count({ phone: "" }),
    reachOf(req),
    prisma.$queryRaw<{ id: string; skilling: number; placement: number }[]>`
      SELECT "clientId" AS id,
             COALESCE(CASE WHEN jsonb_typeof("skillingPrograms") = 'array' THEN jsonb_array_length("skillingPrograms") END, 0)::int AS skilling,
             COALESCE(CASE WHEN jsonb_typeof("placementPrograms") = 'array' THEN jsonb_array_length("placementPrograms") END, 0)::int AS placement
        FROM "ClientCsr" WHERE "skillingPrograms" IS NOT NULL OR "placementPrograms" IS NOT NULL`,
  ]);
  const map = (rs: typeof both) => new Map(rs.map((r) => [r.clientId, r._count._all]));
  const [bothM, noMailM, noPhoneM] = [map(both), map(emptyMail), map(emptyPhone)];
  const reachM = new Map(reach.map((r) => [r.id, r]));
  const progM = new Map(progs.map((l) => [l.id, l]));
  return all.map((g) => {
    const r = reachM.get(g.clientId);
    const l = progM.get(g.clientId);
    return {
      id: g.clientId,
      spocs: g._count._all,
      withEmail: g._count.email - (noMailM.get(g.clientId) ?? 0),
      withMobile: g._count.phone - (noPhoneM.get(g.clientId) ?? 0),
      withBoth: bothM.get(g.clientId) ?? 0,
      campaigns: r?.camps ?? 0,
      whatsapp: r?.wa ?? 0,
      skilling: l?.skilling ?? 0,
      placement: l?.placement ?? 0,
    };
  });
};

/**
 * The summary rows. The counts cover every client of the slice (cached a couple of minutes per
 * person and slice, like the dashboard cards — the Everyone view is ~48k clients); the client
 * details (sales, location, CSR…) load only for the rows asked for.
 * `window` = the rows wanted after sorting (a page); omitted = all, in batches (export).
 */
const buildRows = async (req: Request, q: SummaryQuery, window?: { from: number; to: number }) => {
  // the cache key is the slice: not its order or page
  const { sortBy: _s, sortDir: _d, page: _p, limit: _l, ...slice } = q as SummaryQuery & { page?: number; limit?: number };
  void _s;
  void _d;
  void _p;
  void _l;
  const base = window
    ? (await swr(`cs:${req.user.tenantId}:${req.user.id}:${JSON.stringify(slice)}`, () => computeBase(req, q))).value
    : await computeBase(req, q);
  if (!base.length) return { rows: [] as SummaryRow[], total: 0, totals: null };

  const loadClients = (part: string[]) =>
    prisma.client.findMany({
      where: { id: { in: part } },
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
        assignments: { where: { endedAt: null, role: "SALES" }, orderBy: [{ assignedAt: "asc" }, { id: "asc" }], select: { user: { select: { firstName: true, lastName: true } } } },
      },
    });
  type Detail = Awaited<ReturnType<typeof loadClients>>[number];
  const details = new Map<string, Detail>();
  const loadDetails = async (want: string[]) => {
    for (let i = 0; i < want.length; i += FEW)
      for (const c of await loadClients(want.slice(i, i + FEW))) details.set(c.id, c);
  };

  const toRow = (g: BaseRow): SummaryRow => {
    const c = details.get(g.id);
    const loc = c?.locations[0];
    return {
      id: g.id,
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
      skilling: g.skilling,
      placement: g.placement,
      spocs: g.spocs,
      withEmail: g.withEmail,
      withMobile: g.withMobile,
      withBoth: g.withBoth,
      campaigns: g.campaigns,
      whatsapp: g.whatsapp,
    };
  };

  const ordered = await inOrder(req.user.tenantId, base, q, window);
  const page = window ? ordered.slice(window.from, window.to) : ordered;
  await loadDetails(page.map((g) => g.id));
  const sum = (k: (typeof COUNT_SORTS)[number]) => base.reduce((n, r) => n + r[k], 0);
  return {
    rows: page.map(toRow),
    total: base.length,
    totals: {
      clients: base.length,
      spocs: sum("spocs"),
      withEmail: sum("withEmail"),
      withMobile: sum("withMobile"),
      withBoth: sum("withBoth"),
      campaigns: sum("campaigns"),
      whatsapp: sum("whatsapp"),
      skilling: sum("skilling"),
      placement: sum("placement"),
    },
  };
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
  const { rows, total, totals } = await buildRows(req, q, { from: (q.page - 1) * q.limit, to: q.page * q.limit });
  res.json({
    success: true,
    data: {
      rows,
      totals: totals ?? {
        clients: 0, spocs: 0, withEmail: 0, withMobile: 0, withBoth: 0, campaigns: 0, whatsapp: 0, skilling: 0, placement: 0,
      },
      // CASPA PROGRAM_AVAILABLE / capSel: a column shows only when there is data behind it
      available: await available(),
      meta: pageMeta(total, q.page, q.limit),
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
