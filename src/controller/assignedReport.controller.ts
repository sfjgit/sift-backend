import type { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { clientWhere, coverageQuery, spocSliceSql, type CoverageQuery } from "@/controller/coverage.controller";
import { toSpocResponse } from "@/controller/spoc.controller";
import { ApiError } from "@/utils/httpError";

/**
 * CASPA 🧭 Assigned Report (view_spoc_csr_dashboard.php b2ispoc_handleAssignedReport / _Spocs):
 * Sales Person × Client Category × Developer. Sales Person = the client's Assigned Sales
 * (ClientAssignment role SALES = tbl_csr.assign_sales + assign_csr), Developer = role DEVELOPER
 * (tbl_csr.assign_to, usertype 35). Clients = the clients of the filtered SPOCs, plus the CSR-list clients
 * that match the filters without having a SPOC. The slice is the dashboard cards' own (coverage), so the
 * report and the cards above it count the same SPOCs.
 * Admins + clients.assign only; a non-admin sees only their own Developer rows.
 *
 * Everything is grouped, totalled and paged in the database: the book is past 60,000 clients.
 */
export const assignedReportQuery = coverageQuery;
const NO_CATEGORY = "(No Category)";
const NOBODY = "0";

const idList = z.array(z.union([z.string().uuid(), z.literal(NOBODY)])).max(5000).optional();
const pickShape = {
  /** a row, or the ticked filters: people ("0" = nobody) and category labels; absent = any */
  sid: idList,
  did: idList,
  cat: z.array(z.string().max(300)).max(2000).optional(),
  /** or one client, opened from the clients list */
  clientId: z.string().uuid().optional(),
};
const pageShape = {
  search: z.string().trim().max(200).optional(),
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(10_000).default(100),
};
export const assignedPickBody = z.object(pickShape);
export const assignedClientsBody = z.object({ ...pickShape, ...pageShape });
export const assignedSpocsBody = z.object({ ...pickShape, ...pageShape, kind: z.enum(["all", "email", "mobile", "both"]).default("all") });
type Pick = z.infer<typeof assignedPickBody>;

const assertCanView = (req: Request) => {
  if (!req.user.isSuperAdmin && !req.permissions?.["clients.assign"]) throw ApiError(403, "The Assigned Report is for admins", "FORBIDDEN");
};
const HAS_EMAIL = Prisma.sql`(s.email IS NOT NULL AND s.email <> '')`;
const HAS_PHONE = Prisma.sql`(s.phone IS NOT NULL AND s.phone <> '')`;

/**
 * WITH … cl(id, name, caspa, cat, sales[], devs[], spocs, email, mobile, both): one row per client of the report.
 * Every figure and every list below reads this one definition, so a number and its pop-up cannot disagree.
 */
async function reportSql(req: Request, q: CoverageQuery): Promise<{ slice: Prisma.Sql; cl: Prisma.Sql }> {
  // nothing narrows the clients: the whole CSR list, said in SQL (sending its 30,000 ids costs 2 s)
  const { businessUnitId: bu, owner, ...rest } = q;
  const whole = req.scope === "ALL" && owner === "all" && Object.values(rest).every((v) => v === undefined || v === "");
  const [slice, csr] = await Promise.all([
    spocSliceSql(req, q),
    whole
      ? Prisma.sql`(c."deletedAt" IS NULL AND EXISTS (SELECT 1 FROM "ClientCsr" x WHERE x."clientId" = c.id) ${bu ? Prisma.sql`AND c."businessUnitId" = ${bu}` : Prisma.empty})`
      : clientWhere(req, q)
          .then((w) => prisma.client.findMany({ where: { AND: [w, { csr: { isNot: null } }] }, select: { id: true } }))
          // = ANY, not a join with unnest(): the planner cannot see how long the list is and picks a nested loop
          .then((ids) => Prisma.sql`c.id = ANY(${ids.map((c) => c.id)}::text[])`),
  ]);
  // a non-admin sees other people's developer rows as "(No Developer)"
  const mine = req.user.isSuperAdmin ? Prisma.empty : Prisma.sql`AND a."userId" = ${req.user.id}`;
  // No join here depends on a guessed row count (filtered slices are guessed at "1 row", and then a hash join turns into a
  // 30-second nested loop): the two client sources are stacked and summed, everything else is looked up by index.
  const people = (role: "SALES" | "DEVELOPER", only: Prisma.Sql) => Prisma.sql`
    coalesce(nullif(ARRAY(SELECT DISTINCT a."userId" FROM "ClientAssignment" a
      WHERE a."clientId" = c.id AND a."endedAt" IS NULL AND a.role::text = ${role} ${only}), '{}'), ARRAY[${NOBODY}]::text[])`;
  const cl = Prisma.sql`
    parts AS (
      SELECT s."clientId" AS id, 1 AS spocs, ${HAS_EMAIL}::int AS email, ${HAS_PHONE}::int AS mobile, (${HAS_EMAIL} AND ${HAS_PHONE})::int AS "both"
      FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId" WHERE ${slice}
      UNION ALL
      SELECT c.id, 0, 0, 0, 0 FROM "Client" c WHERE ${csr}
    ),
    ids AS MATERIALIZED (
      SELECT id, SUM(spocs)::int AS spocs, SUM(email)::int AS email, SUM(mobile)::int AS mobile, SUM("both")::int AS "both" FROM parts GROUP BY id
    ),
    cl AS MATERIALIZED (
      SELECT c.id, c.name, c."legacyCaspaId" AS caspa,
        coalesce((SELECT nullif(btrim(l.label), '') FROM "ClientRegistration" r JOIN "Lookup" l ON l.id = r."categoryId" WHERE r."clientId" = c.id), ${NO_CATEGORY}) AS cat,
        ${people("SALES", Prisma.empty)} AS sales, ${people("DEVELOPER", mine)} AS devs,
        ids.spocs, ids.email, ids.mobile, ids."both"
      FROM ids JOIN "Client" c ON c.id = ids.id
    )`;
  return { slice, cl };
}

/** the clients of cl that a row (or the ticked filters) stands for */
const picked = (b: Pick): Prisma.Sql =>
  Prisma.join(
    [
      Prisma.sql`TRUE`,
      ...(b.clientId ? [Prisma.sql`cl.id = ${b.clientId}`] : []),
      ...(b.sid ? [Prisma.sql`cl.sales && ${b.sid}::text[]`] : []),
      ...(b.did ? [Prisma.sql`cl.devs && ${b.did}::text[]`] : []),
      ...(b.cat ? [Prisma.sql`cl.cat = ANY(${b.cat}::text[])`] : []),
    ],
    " AND ",
  );

interface Figures {
  clients: number;
  spocs: number;
  email: number;
  mobile: number;
  both: number;
}
const SUMS = Prisma.sql`COUNT(*)::int AS clients, coalesce(SUM(cl.spocs), 0)::int AS spocs, coalesce(SUM(cl.email), 0)::int AS email,
  coalesce(SUM(cl.mobile), 0)::int AS mobile, coalesce(SUM(cl."both"), 0)::int AS "both"`;

const namesOf = async (ids: Iterable<string>) => {
  const users = await prisma.user.findMany({ where: { id: { in: [...new Set(ids)].filter((i) => i !== NOBODY) } }, select: { id: true, firstName: true, lastName: true } });
  return Object.fromEntries(users.map((u) => [u.id, `${u.firstName} ${u.lastName ?? ""}`.trim()]));
};

/** the rows, and the Total that counts each client once */
export const assignedReport = async (req: Request, res: Response) => {
  assertCanView(req);
  const { cl } = await reportSql(req, req.validatedQuery as CoverageQuery);
  const rows = await prisma.$queryRaw<(Figures & { sid: string | null; cat: string | null; did: string | null })[]>`
    WITH ${cl}
    SELECT sid, cl.cat, did, ${SUMS} FROM cl, unnest(cl.sales) sid, unnest(cl.devs) did GROUP BY 1, 2, 3
    UNION ALL
    SELECT NULL, NULL, NULL, ${SUMS} FROM cl`;
  const groups = rows.filter((r) => r.sid !== null);
  const total = rows.find((r) => r.sid === null);
  res.json({
    success: true,
    data: {
      groups,
      total: { clients: total?.clients ?? 0, spocs: total?.spocs ?? 0, email: total?.email ?? 0, mobile: total?.mobile ?? 0, both: total?.both ?? 0 },
      names: await namesOf(groups.flatMap((g) => [g.sid!, g.did!])),
      devOnlyMe: !req.user.isSuperAdmin,
    },
  });
};

/** the Total under the ticked filters */
export const assignedReportTotal = async (req: Request, res: Response) => {
  assertCanView(req);
  const { cl } = await reportSql(req, req.validatedQuery as CoverageQuery);
  const [t] = await prisma.$queryRaw<Figures[]>`WITH ${cl} SELECT ${SUMS} FROM cl WHERE ${picked(req.validatedBody as Pick)}`;
  res.json({ success: true, data: t });
};

/** the clients behind a number, most SPOCs first */
export const assignedReportClients = async (req: Request, res: Response) => {
  assertCanView(req);
  const b = req.validatedBody as z.infer<typeof assignedClientsBody>;
  const { cl } = await reportSql(req, req.validatedQuery as CoverageQuery);
  const like = `%${b.search ?? ""}%`;
  const found = b.search
    ? Prisma.sql`AND (cl.name ILIKE ${like} OR cl.cat ILIKE ${like} OR cl.caspa::text LIKE ${like}
        OR EXISTS (SELECT 1 FROM "User" u WHERE u.id = ANY(cl.sales || cl.devs) AND concat_ws(' ', u."firstName", u."lastName") ILIKE ${like}))`
    : Prisma.empty;
  const rows = await prisma.$queryRaw<
    { n: number; id: string; name: string; caspaId: number | null; cat: string; sales: string[]; devs: string[]; spocs: number; email: number; mobile: number; both: number }[]
  >`
    WITH ${cl}
    SELECT COUNT(*) OVER ()::int AS n, cl.id, cl.name, cl.caspa AS "caspaId", cl.cat, cl.sales, cl.devs, cl.spocs, cl.email, cl.mobile, cl."both"
    FROM cl WHERE ${picked(b)} ${found}
    ORDER BY cl.spocs DESC, cl.name, cl.id LIMIT ${b.limit} OFFSET ${(b.page - 1) * b.limit}`;
  const names = await namesOf(rows.flatMap((r) => [...r.sales, ...r.devs]));
  const people = (ids: string[]) => ids.filter((i) => i !== NOBODY).map((i) => names[i] ?? i);
  res.json({
    success: true,
    data: { total: rows[0]?.n ?? 0, rows: rows.map(({ n: _n, ...r }) => ({ ...r, sales: people(r.sales), devs: people(r.devs) })) },
  });
};

/** the SPOCs behind a number */
export const assignedReportSpocs = async (req: Request, res: Response) => {
  assertCanView(req);
  const b = req.validatedBody as z.infer<typeof assignedSpocsBody>;
  const { slice, cl } = await reportSql(req, req.validatedQuery as CoverageQuery);
  const like = `%${b.search ?? ""}%`;
  // hidden contacts must not be findable by typing them either
  const contact = req.permissions?.["spocs.view_contact"] ? Prisma.sql`OR s.email ILIKE ${like} OR s.phone ILIKE ${like}` : Prisma.empty;
  const where = Prisma.join(
    [
      slice,
      Prisma.sql`s."clientId" IN (SELECT cl.id FROM cl WHERE ${picked(b)})`,
      ...(b.kind === "email" || b.kind === "both" ? [HAS_EMAIL] : []),
      ...(b.kind === "mobile" || b.kind === "both" ? [HAS_PHONE] : []),
      ...(b.search
        ? [Prisma.sql`(concat_ws(' ', s."firstName", s."lastName") ILIKE ${like} OR s.designation ILIKE ${like} OR s.state ILIKE ${like} OR c.name ILIKE ${like} ${contact})`]
        : []),
    ],
    " AND ",
  );
  const ids = await prisma.$queryRaw<{ id: string; n: number }[]>`
    WITH ${cl}
    SELECT s.id, COUNT(*) OVER ()::int AS n FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId" WHERE ${where}
    ORDER BY c.name, s."firstName", s.id LIMIT ${b.limit} OFFSET ${(b.page - 1) * b.limit}`;
  const rows = await prisma.clientSpoc.findMany({
    where: { id: { in: ids.map((r) => r.id) } },
    select: {
      id: true, legacyCaspaId: true, firstName: true, lastName: true, designation: true, email: true, phone: true, state: true, distanceKm: true,
      client: { select: { id: true, name: true, legacyCaspaId: true, company: { select: { category: { select: { label: true } } } } } },
    },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  res.json({
    success: true,
    data: {
      total: ids[0]?.n ?? 0,
      rows: ids.flatMap(({ id }) => {
        const raw = byId.get(id);
        if (!raw) return [];
        // contacts are hidden from roles that may not see them, as in every SPOC list
        const s = toSpocResponse(raw, req.permissions ?? {});
        return [{
          id, caspaId: s.legacyCaspaId, name: `${s.firstName} ${s.lastName ?? ""}`.trim(), designation: s.designation,
          email: s.email, phone: s.phone, state: s.state, distanceKm: s.distanceKm == null ? null : Number(s.distanceKm),
          client: { id: s.client.id, caspaId: s.client.legacyCaspaId, name: s.client.name, cat: s.client.company?.category?.label ?? null },
        }];
      }),
    },
  });
};
