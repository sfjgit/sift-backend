// File: coverage.controller.ts
// Path: src/controller/coverage.controller.ts
//
// COVERAGE — the CEO dashboard's figures (10 Dec 2026). Rebuilt from CASPA's
// combined_spoc_dashboard.php, which measured one thing and measured it well: REACH AND GAPS.
// Not money — there is no revenue anywhere in that page. How much of the book can we actually
// contact: clients with no SPOC at all, SPOCs with no email, no mobile, no LinkedIn.
//
// Two things are done differently from CASPA on purpose:
//   • it had six near-identical files (CSR / KaaS / TaaS / B2G / B2I / combined) that have
//     already drifted thousands of lines apart. This is ONE endpoint; which slice you want is
//     a filter (businessUnitId / serviceLineId), because the data model made that possible.
//   • its figures were a page of rows tallied in PHP. These are counted in SQL over EVERY
//     matching row, so a number on the dashboard is the real number.
//
//   GET /dashboard/coverage
//
// Every figure obeys the caller's scope, the same as the clients and SPOC lists.

import { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { associateSpocSql, clientScopeWhere, getReportingLineIds, ownedSpocWhere, resolveScopeUserIds, spocScopeWhere } from "@/services/scope.service";
import { TOKEN_COLS, clientFilterWhere, programClientIds, workedClient } from "@/controller/spocClientFilters";
import type { PermissionMap } from "@/services/permission.service";
import { swr } from "@/utils/swrCache";
import { EMPTY_LIST_QUERY, segmentWhere, spocListWhere, toSpocResponse } from "@/controller/spoc.controller";
import { listSpocsQuery, type ListSpocsQuery } from "@/validators/client.validators";

export const coverageQuery = z.object({
  businessUnitId: z.string().uuid().optional(),
  serviceLineId: z.string().uuid().optional(),
  clientCategoryId: z.string().uuid().optional(),
  state: z.string().trim().max(100).optional(),
  /** whose book — mine, my team's, or everyone I may see */
  owner: z.enum(["me", "team", "all"]).default("all"),
  search: z.string().trim().max(200).optional(),
  /** CASPA's segment tabs — the cards must narrow with the grid, not sit above it saying 47,619 */
  segment: z.enum(["it", "nonit", "itexp", "impl", "donor"]).optional(),
  /**
   * The workspace filter panel, whole, as a query string ("cCountry=United+Arab+Emirates&…"),
   * read with the SPOC list's own rules. Every figure then counts only SPOCs that match, so a
   * card never shows all of India above a UAE-only grid. Clients: a filter on the client itself
   * (country, state, CSR facts…) picks clients directly, with or without a SPOC; a filter on the
   * person (no email, stage…) needs a SPOC that matches — see clientWhere().
   * Its own parameter, because the panel's `state` (the SPOC's) is not this endpoint's `state`
   * (the client's).
   */
  f: z.string().max(8000).optional(),
});
export type CoverageQuery = z.infer<typeof coverageQuery>;

// the panel's filters as a SPOC condition — resolved once per request query, it is asked for often
const panelMemo = new WeakMap<object, Promise<Prisma.ClientSpocWhereInput | null>>();
function panelWhere(req: Request, q: CoverageQuery): Promise<Prisma.ClientSpocWhereInput | null> {
  if (!q.f) return Promise.resolve(null);
  let p = panelMemo.get(q);
  if (!p) {
    const panel = listSpocsQuery.parse(Object.fromEntries(new URLSearchParams(q.f)));
    p = spocListWhere(req, { ...EMPTY_LIST_QUERY, ...panel } as unknown as ListSpocsQuery);
    panelMemo.set(q, p);
  }
  return p;
}

// Panel filters that describe the CLIENT itself (its address, CSR facts, programmes, stacks…).
// They pick clients directly — a UAE client with no SPOC yet is still a UAE client (930, not the
// 552 that have a SPOC). Any other panel filter is about a person, so the client needs a SPOC
// that matches it.
const CLIENT_KEYS = new Set<string>([
  "cCountry", "cState", "cDistrict", "cPincode", "region", "internshipType", "yrIn", "prog", "stacks", "tech",
  ...Object.keys(TOKEN_COLS),
]);
const NO_FILTER = listSpocsQuery.parse({}) as Record<string, unknown>;

/** a SPOC condition that only looks at the client → the same condition on Client, or null */
function toClientWhere(w: Prisma.ClientSpocWhereInput): Prisma.ClientWhereInput | null {
  const keys = Object.keys(w);
  if (keys.length !== 1) return null;
  if (w.client) return w.client as Prisma.ClientWhereInput;
  if (w.clientId) return { id: w.clientId as Prisma.StringFilter };
  if (w.NOT && !Array.isArray(w.NOT)) {
    const inner = toClientWhere(w.NOT);
    return inner ? { NOT: inner } : null;
  }
  return null;
}

type ClientPanel = { client: Prisma.ClientWhereInput[]; needsSpoc: boolean } | null;
const clientPanelMemo = new WeakMap<object, Promise<ClientPanel>>();
function clientPanel(q: CoverageQuery): Promise<ClientPanel> {
  if (!q.f) return Promise.resolve(null);
  let p = clientPanelMemo.get(q);
  if (!p) {
    p = (async () => {
      const panel = listSpocsQuery.parse(Object.fromEntries(new URLSearchParams(q.f))) as Record<string, unknown>;
      const active = Object.keys(panel).filter(
        (k) => panel[k] !== undefined && JSON.stringify(panel[k]) !== JSON.stringify(NO_FILTER[k]),
      );
      const own = Object.fromEntries(active.filter((k) => CLIENT_KEYS.has(k)).map((k) => [k, panel[k]]));
      const parts = (await clientFilterWhere({ ...NO_FILTER, ...own } as ListSpocsQuery)).map(toClientWhere);
      // a shape we can't move onto Client → keep the old, SPOC-based reading
      if (parts.some((x) => x === null)) return null;
      return { client: parts as Prisma.ClientWhereInput[], needsSpoc: active.some((k) => !CLIENT_KEYS.has(k)) };
    })();
    clientPanelMemo.set(q, p);
  }
  return p;
}

/** the clients this dashboard is about: client filters pick clients; SPOC filters need a matching SPOC */
export async function clientWhere(req: Request, q: CoverageQuery): Promise<Prisma.ClientWhereInput> {
  const base = await clientBaseWhere(req, q);
  const panel = await panelWhere(req, q);
  if (!panel) return base;
  const split = await clientPanel(q);
  if (!split) return { AND: [base, { spocs: { some: panel } }] };
  return { AND: [base, ...split.client, ...(split.needsSpoc ? [{ spocs: { some: panel } }] : [])] };
}

async function clientBaseWhere(req: Request, q: CoverageQuery): Promise<Prisma.ClientWhereInput> {
  const owners =
    q.owner === "me"
      ? [req.user.id]
      : q.owner === "team"
        ? [req.user.id, ...(await getReportingLineIds(req.user.id))]
        : null;
  // the IT / Non-IT / Implementor / Donor tabs describe the client, so they narrow clients too
  const seg = segmentWhere(q.segment);
  const segClient = seg && toClientWhere(seg);
  return {
    // the scope goes in as a whole: spread beside the others, its own AND / assignments would replace theirs (or be replaced)
    AND: [await clientScopeWhere(req.user, req.scope!), ...(segClient ? [segClient] : [])],
    deletedAt: null,
    ...(q.businessUnitId && { businessUnitId: q.businessUnitId }),
    ...(q.serviceLineId && { serviceLines: { some: { serviceLineId: q.serviceLineId } } }),
    ...(q.clientCategoryId && { company: { categoryId: q.clientCategoryId } }),
    ...(q.state && { locations: { some: { state: { equals: q.state, mode: "insensitive" } } } }),
    ...(q.search && { name: { contains: q.search, mode: "insensitive" } }),
    ...(owners && { assignments: { some: { userId: { in: owners }, endedAt: null } } }),
  };
}

/** the people at those clients */
export async function spocWhere(req: Request, q: CoverageQuery): Promise<Prisma.ClientSpocWhereInput> {
  const owners =
    q.owner === "me"
      ? [req.user.id]
      : q.owner === "team"
        ? [req.user.id, ...(await getReportingLineIds(req.user.id))]
        : null;
  const base: Prisma.ClientSpocWhereInput = {
    AND: [await spocScopeWhere(req.user, req.scope!), ...(owners ? [ownedSpocWhere(req.scope, owners)] : [])],
    isActive: true,
    client: await clientBaseWhere(req, q),
    ...(q.businessUnitId && { businessUnitId: q.businessUnitId }),
    ...(q.serviceLineId && { serviceLineId: q.serviceLineId }),
  };
  const panel = await panelWhere(req, q);
  return panel ? { AND: [base, panel] } : base;
}

/** a contact field that is there — empty string counts as missing, which it is */
const present = (field: "email" | "phone" | "linkedinUrl"): Prisma.ClientSpocWhereInput => ({
  AND: [{ [field]: { not: null } }, { [field]: { not: "" } }],
});


// ── the SPOC-side figures, in ONE query ──────────────────────────────────────
//
// These eleven numbers used to be eleven separate Prisma calls fired together.
// Each is only ~200 ms on its own, but at ~190 ms per round trip to Neon, eleven
// of them held eleven pool connections and starved every other request on the
// box — measured: coverage ran at a 2.7 s median and a 13.4 s tail, and an
// unrelated /me/work took 9.6 s waiting for a connection.
//
// Conditional aggregation does all eleven in one pass and returns a single row:
// 3,631 ms -> 258 ms measured on 47,620 SPOCs.
//
// The WHERE below must stay in step with spocWhere()/clientWhere() above. It is
// built from the SAME resolved inputs, right next to them, and
// scripts/verifyCoverage.ts compares both paths across filter combinations.
interface SpocOnePass {
  total: number;
  with_email: number;
  with_phone: number;
  with_li: number;
  both: number;
  any_gap: number;
  unique_emails: number;
  unique_mobiles: number;
  dup_mobs: number;
  dup_mob_rows: number;
  blank_mobs: number;
  clients_covered: number;
  dup_addrs: number;
  dup_rows: number;
  pre_mql: number;
  mql: number;
  sql_: number;
  call_priority: number;
  worked: number;
  wa_sent: number;
  clients_assigned: number;
  clients_unassigned: number;
  spocs_assigned: number;
  spocs_unassigned: number;
  with_call_status: number;
}

/**
 * The SPOC slice, as SQL. Shared by the scalar counts and the breakdowns so the two can never
 * disagree about what "in view" means — CASPA computes its cards and its charts from different
 * queries, which is why its numbers drift apart.
 */
export async function spocSliceSql(req: Request, q: CoverageQuery): Promise<Prisma.Sql> {
  const owners =
    q.owner === "me"
      ? [req.user.id]
      : q.owner === "team"
        ? [req.user.id, ...(await getReportingLineIds(req.user.id))]
        : null;
  // the same ids the Prisma scope builders use
  const scopeIds = await resolveScopeUserIds(req.user, req.scope!);
  const associate = req.scope === "ASSIGNED_CLIENTS";

  const and: Prisma.Sql[] = [
    Prisma.sql`s."isActive" = true`,
    Prisma.sql`c."deletedAt" IS NULL`,
    // the roster hides rows whose e-mail AND phone are both known wrong (dataFlagWhere in
    // spoc.controller.ts), so the cards must hide them too — otherwise the screen shows
    // "SPOCs 47,620" directly above a grid that says 47,619
    Prisma.sql`(s."dataFlag" IS NULL OR s."dataFlag" <> 'BOTH_WRONG')`,
  ];
  if (scopeIds && associate) {
    // spocScopeWhere for a CASPA Associate (scope.service.ts associateSpocWhere)
    and.push(associateSpocSql(scopeIds));
  } else if (scopeIds) {
    // clientScopeWhere: assigned to it, created it, or owns one of its SPOCs
    and.push(Prisma.sql`s."handlerId" = ANY(${scopeIds})`);
    and.push(Prisma.sql`(
      EXISTS (SELECT 1 FROM "ClientAssignment" a WHERE a."clientId" = c.id AND a."userId" = ANY(${scopeIds}) AND a."endedAt" IS NULL)
      OR c."createdById" = ANY(${scopeIds})
      OR EXISTS (SELECT 1 FROM "ClientSpoc" sx WHERE sx."clientId" = c.id AND sx."handlerId" = ANY(${scopeIds}))
    )`);
  }
  if (owners && associate) {
    and.push(associateSpocSql(owners));
  } else if (owners) {
    and.push(Prisma.sql`s."handlerId" = ANY(${owners})`);
    and.push(Prisma.sql`EXISTS (SELECT 1 FROM "ClientAssignment" a WHERE a."clientId" = c.id AND a."userId" = ANY(${owners}) AND a."endedAt" IS NULL)`);
  }
  if (q.businessUnitId) {
    and.push(Prisma.sql`s."businessUnitId" = ${q.businessUnitId}`);
    and.push(Prisma.sql`c."businessUnitId" = ${q.businessUnitId}`);
  }
  if (q.serviceLineId) {
    and.push(Prisma.sql`s."serviceLineId" = ${q.serviceLineId}`);
    and.push(Prisma.sql`EXISTS (SELECT 1 FROM "ClientServiceLine" csl WHERE csl."clientId" = c.id AND csl."serviceLineId" = ${q.serviceLineId})`);
  }
  if (q.clientCategoryId)
    and.push(Prisma.sql`EXISTS (SELECT 1 FROM "ClientRegistration" r WHERE r."clientId" = c.id AND r."categoryId" = ${q.clientCategoryId})`);
  if (q.state)
    and.push(Prisma.sql`EXISTS (SELECT 1 FROM "ClientLocation" l WHERE l."clientId" = c.id AND lower(l.state) = lower(${q.state}))`);
  if (q.search) and.push(Prisma.sql`c.name ILIKE ${`%${q.search}%`}`);

  // the panel's filters live in Prisma terms, so they reach SQL as the matching ids. A panel
  // filter narrows the slice (UAE: 2,371 of 294k), so this is a small set; IN (SELECT unnest)
  // is a hashed semi-join, not a scan of the array per row.
  if (q.f) {
    // The chips and pills keep big slices ("No email" is 157k SPOCs): shipping those ids costs
    // ~20 s, and so do the plain dropdowns (Karnataka: 32k). They are written as SQL here instead — and that is
    // only trusted when it counts exactly what the list's own filter counts; otherwise the ids.
    const fast = chipSql(q.f);
    if (fast) {
      const sql = Prisma.join([...and, ...fast], " AND ");
      const [[row], n] = await Promise.all([
        prisma.$queryRaw<{ k: number }[]>`SELECT count(*)::int AS k FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId" WHERE ${sql}`,
        prisma.clientSpoc.count({ where: await spocWhere(req, q) }),
      ]);
      if (row?.k === n) {
        and.push(...fast);
        return finishSlice(and, q);
      }
    }
    const ids = (await prisma.clientSpoc.findMany({ where: await spocWhere(req, q), select: { id: true } })).map((r) => r.id);
    and.push(ids.length ? Prisma.sql`s.id IN (SELECT unnest(${ids}::text[]))` : Prisma.sql`FALSE`);
  }
  return finishSlice(and, q);
}

/** the filters that are plain tests, as SQL (same rules as spoc.controller chipWhere / contactChips / spocListWhere),
 *  or null when f holds anything else */
// "is one of" on the SPOC's own row, on its client's registration, on the client's primary address
const SPOC_IN = [
  "district", "city", "pincode", "seniority", "salesStatusId", "sourceId", "roleCategoryId", "decisionAuthorityId",
  "orgTypeId", "revenueBandId", "handlerId", "emailStatus",
] as const;
const REG_IN = { clientCategoryId: "categoryId", industryId: "industryId", employeeSizeId: "employeeSizeId" } as const;
const LOC_IN = { cState: "state", cDistrict: "district", cPincode: "pincode", cCountry: "country" } as const;
const CHIP_KEYS = new Set<string>([
  "missing", "has", "leadStage", "callPriority", "state", "search", ...SPOC_IN, ...Object.keys(REG_IN), ...Object.keys(LOC_IN),
]);
const CHIP_COL: Record<string, string> = { email: "email", phone: "phone", linkedin: "linkedinUrl", designation: "designation" };
function chipSql(f: string): Prisma.Sql[] | null {
  const raw = new URLSearchParams(f);
  if ([...raw.keys()].some((k) => !CHIP_KEYS.has(k))) return null;
  const q = listSpocsQuery.parse(Object.fromEntries(raw));
  const col = (k: string) => Prisma.raw(`s."${CHIP_COL[k]}"`);
  const blank = (k: string) => Prisma.sql`(${col(k)} IS NULL OR ${col(k)} = '')`;
  const out: Prisma.Sql[] = [];
  for (const m of q.missing ?? []) {
    if (m === "any") out.push(Prisma.sql`(${blank("email")} OR ${blank("phone")} OR ${blank("linkedin")})`);
    else if (CHIP_COL[m]) out.push(blank(m));
    else return null;
  }
  for (const h of q.has ?? []) {
    if (!CHIP_COL[h]) return null;
    out.push(Prisma.sql`(${col(h)} IS NOT NULL AND ${col(h)} <> '')`);
  }
  if (q.leadStage?.length) out.push(Prisma.sql`s."leadStage"::text = ANY(${q.leadStage as string[]})`);
  if (q.callPriority !== undefined) out.push(Prisma.sql`s."callPriority" = ${q.callPriority}`);
  const oneOf = (alias: "s" | "r" | "l", column: string, values: readonly string[]) =>
    Prisma.sql`${Prisma.raw(`${alias}."${column}"`)}::text = ANY(${[...values]})`;
  for (const k of SPOC_IN) if (q[k]?.length) out.push(oneOf("s", k, q[k]!));
  if (q.state?.length) {
    // "Not recorded" = the blank bar of the states chart
    const named = oneOf("s", "state", q.state.filter((v) => v !== "Not recorded"));
    out.push(q.state.includes("Not recorded") ? Prisma.sql`(${named} OR s.state IS NULL)` : named);
  }
  const reg = Object.entries(REG_IN).flatMap(([k, col]) => {
    const v = q[k as keyof typeof REG_IN];
    return v?.length ? [oneOf("r", col, v)] : [];
  });
  if (reg.length) out.push(Prisma.sql`c.id IN (SELECT r."clientId" FROM "ClientRegistration" r WHERE ${Prisma.join(reg, " AND ")})`);
  const loc = Object.entries(LOC_IN).flatMap(([k, col]) => {
    const v = q[k as keyof typeof LOC_IN];
    return v?.length ? [oneOf("l", col, v)] : [];
  });
  if (loc.length) out.push(Prisma.sql`c.id IN (SELECT l."clientId" FROM "ClientLocation" l WHERE l."isPrimary" AND ${Prisma.join(loc, " AND ")})`);
  for (const word of (q.search ?? "").split(/\s+/).filter(Boolean).slice(0, 8)) {
    const like = `%${word}%`;
    out.push(Prisma.sql`(s."firstName" ILIKE ${like} OR s."lastName" ILIKE ${like} OR s.email ILIKE ${like} OR s.designation ILIKE ${like} OR c.name ILIKE ${like})`);
  }
  return out;
}

function finishSlice(and: Prisma.Sql[], q: CoverageQuery): Prisma.Sql {
  // Segment tabs. Kept identical to segmentWhere() in spoc.controller.ts — the keywords, and
  // the "Telecommunications & Internet Services is never IT" exclusion.
  if (q.segment) {
    const isIt = Prisma.sql`EXISTS (
      SELECT 1 FROM "ClientRegistration" cr JOIN "Lookup" il ON il.id = cr."industryId"
      WHERE cr."clientId" = c.id
        AND (lower(il.label) LIKE '%information technology%'
          OR lower(il.label) LIKE '%it/computers%'
          OR lower(il.label) LIKE '%software%'
          OR lower(il.label) LIKE '%internet%'
          OR lower(il.label) LIKE '%online classified%')
        AND NOT (lower(il.label) LIKE '%telecommunications%' AND lower(il.label) LIKE '%internet services%')
    )`;
    const role = (code: string) => Prisma.sql`EXISTS (
      SELECT 1 FROM "ClientCsr" cc JOIN "Lookup" rl ON rl.id = cc."csrRoleId"
      WHERE cc."clientId" = c.id AND rl.code = ${code}
    )`;
    if (q.segment === "it") and.push(isIt);
    else if (q.segment === "nonit") and.push(Prisma.sql`NOT ${isIt}`);
    else if (q.segment === "itexp")
      and.push(Prisma.sql`EXISTS (SELECT 1 FROM "ClientCsr" cx WHERE cx."clientId" = c.id AND cx."itExpenses" IS NOT NULL AND cx."itExpenses" <> '')`);
    else if (q.segment === "impl") and.push(role("IMPLEMENTING_AGENCY"));
    else if (q.segment === "donor") and.push(role("DONOR"));
  }

  return Prisma.join(and, " AND ");
}

async function spocOnePass(where: Prisma.Sql): Promise<SpocOnePass> {
  const rows = await prisma.$queryRaw<SpocOnePass[]>`
    -- the rows are read once and every plain figure is counted in that one pass (one scan per figure took 2 s);
    -- distinct things (addresses, numbers, clients) are grouped first, which also saves the big sorts;
    -- "has a task / replied / …" is an IN list on purpose: read once, where EXISTS here looked it up per SPOC
    WITH scoped AS (
      SELECT s.id, s.email, s.phone, s."linkedinUrl", s."clientId", s."leadStage", s."callPriority", s."callStatus"
      FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId"
      WHERE ${where}
    ), em AS (
      SELECT email, COUNT(*) AS n FROM scoped WHERE email IS NOT NULL AND email <> '' GROUP BY 1
    ), dup AS (
      SELECT SUM(n) AS n FROM em GROUP BY lower(btrim(email)) HAVING SUM(n) > 1
    ), mob AS (
      -- SL3, CASPA getMobileStats: a number = its last 10 digits after cleaning
      SELECT right(d, 10) AS m, SUM(n) AS n
      FROM (SELECT regexp_replace(phone, '[^0-9]', '', 'g') AS d, COUNT(*) AS n FROM scoped WHERE phone <> '' GROUP BY phone) x
      WHERE length(d) >= 10 GROUP BY 1
    ), cl AS (
      -- SL2, CASPA getAssignEmpStats: a client is "assigned" when someone is on it right now
      SELECT g.n, EXISTS (SELECT 1 FROM "ClientAssignment" a WHERE a."clientId" = g."clientId" AND a."endedAt" IS NULL) AS on_it
      FROM (SELECT "clientId", COUNT(*) AS n FROM scoped GROUP BY 1) g
    ), leadstage AS (
      -- the Leads board's DERIVED stage (leads.controller getLeads), so the dashboard's
      -- Pre-MQL / MQL / SQL counts match the board those buttons now open: a SPOC is a lead
      -- when it replied to a campaign, was staged by hand, or was added by hand; a booked
      -- meeting makes it MQL, a closed deal / shared MoU makes it SQL; a higher hand-set stage wins.
      SELECT
        CASE WHEN
             sc.id IN (SELECT "spocId" FROM "CampaignRecipient" WHERE "repliedAt" IS NOT NULL AND "spocId" IS NOT NULL)
          OR sc."leadStage" <> 'NONE'
          OR sc.id IN (SELECT "spocId" FROM "PreMqlEntry" WHERE "deletedAt" IS NULL AND "spocId" IS NOT NULL)
        THEN
          CASE
            WHEN sc."leadStage" = 'SQL'
              OR sc.id IN (
                SELECT t."spocId" FROM "WorkTask" t JOIN "MeetingDetail" m ON m."taskId" = t.id
                WHERE t."spocId" IS NOT NULL AND t.kind = 'MEETING'
                  AND ((m."proposalStatus" ~* '(deal\\s*(completed|closed)|closed\\s*won|won)'
                        AND m."proposalStatus" !~* 'lost') OR m."mouShared" = true))
              THEN 'SQL'
            WHEN sc."leadStage" = 'MQL'
              OR sc.id IN (SELECT "spocId" FROM "WorkTask" WHERE kind = 'MEETING' AND "spocId" IS NOT NULL)
              THEN 'MQL'
            ELSE 'PRE_MQL'
          END
        END AS stage
      FROM scoped sc
    ), plain AS (
      SELECT
        COUNT(*)::int AS total,
        (COUNT(*) FILTER (WHERE email IS NOT NULL AND email <> ''))::int AS with_email,
        (COUNT(*) FILTER (WHERE phone IS NOT NULL AND phone <> ''))::int AS with_phone,
        (COUNT(*) FILTER (WHERE "linkedinUrl" IS NOT NULL AND "linkedinUrl" <> ''))::int AS with_li,
        (COUNT(*) FILTER (WHERE email IS NOT NULL AND email <> '' AND phone IS NOT NULL AND phone <> ''))::int AS both,
        (COUNT(*) FILTER (WHERE email IS NULL OR email = '' OR phone IS NULL OR phone = '' OR "linkedinUrl" IS NULL OR "linkedinUrl" = ''))::int AS any_gap,
        (COUNT(*) FILTER (WHERE phone IS NULL OR btrim(phone) = ''))::int AS blank_mobs,
        (COUNT(*) FILTER (WHERE "callPriority" = true))::int AS call_priority,
        -- "worked" = CASPA's b2ispoc_workedCond: a call status, a comment, a task or call history.
        -- Same rule as spocClientFilters.workedSpoc, which the chip filters with.
        (COUNT(*) FILTER (WHERE
             x."callStatus" IS NOT NULL
          OR x.id IN (SELECT "spocId" FROM "WorkTask" WHERE "spocId" IS NOT NULL)
          OR x.id IN (SELECT "spocId" FROM "ClientNote" WHERE "spocId" IS NOT NULL)
          OR x.id IN (SELECT "spocId" FROM "SpocCallEvent" WHERE "spocId" IS NOT NULL)))::int AS worked,
        (COUNT(*) FILTER (WHERE
          x.id IN (SELECT "spocId" FROM "CampaignRecipient" WHERE "sentAt" IS NOT NULL AND "spocId" IS NOT NULL)))::int AS wa_sent,
        -- SL2, CASPA getCallStatusStats
        (COUNT(*) FILTER (WHERE "callStatus" IS NOT NULL))::int AS with_call_status
      FROM scoped x
    )
    SELECT plain.*, e.*, d.*, m.*, k.*, l.*
      FROM plain,
        (SELECT COUNT(*)::int AS unique_emails FROM em) e,
        (SELECT COUNT(*)::int AS dup_addrs, COALESCE(SUM(n), 0)::int AS dup_rows FROM dup) d,
        (SELECT COUNT(*)::int AS unique_mobiles,
                (COUNT(*) FILTER (WHERE n > 1))::int AS dup_mobs,
                COALESCE(SUM(n) FILTER (WHERE n > 1), 0)::int AS dup_mob_rows FROM mob) m,
        (SELECT COUNT(*)::int AS clients_covered,
                (COUNT(*) FILTER (WHERE on_it))::int AS clients_assigned,
                (COUNT(*) FILTER (WHERE NOT on_it))::int AS clients_unassigned,
                COALESCE(SUM(n) FILTER (WHERE on_it), 0)::int AS spocs_assigned,
                COALESCE(SUM(n) FILTER (WHERE NOT on_it), 0)::int AS spocs_unassigned FROM cl) k,
        (SELECT (COUNT(*) FILTER (WHERE stage = 'PRE_MQL'))::int AS pre_mql,
                (COUNT(*) FILTER (WHERE stage = 'MQL'))::int AS mql,
                (COUNT(*) FILTER (WHERE stage = 'SQL'))::int AS sql_ FROM leadstage) l`;
  // the aggregate always yields exactly one row; the fallback is for the type only
  return (
    rows[0] ?? {
      total: 0, with_email: 0, with_phone: 0, with_li: 0, both: 0, any_gap: 0,
      unique_emails: 0, unique_mobiles: 0, dup_mobs: 0, dup_mob_rows: 0, blank_mobs: 0, clients_covered: 0, dup_addrs: 0, dup_rows: 0,
      pre_mql: 0, mql: 0, sql_: 0, call_priority: 0, worked: 0, wa_sent: 0,
      clients_assigned: 0, clients_unassigned: 0, spocs_assigned: 0, spocs_unassigned: 0, with_call_status: 0,
    }
  );
}

/** one row per bar in the two mini charts CASPA puts beside the cards */
export interface Breakdown {
  /** what the drill-down filters on: a category id, or the state's own name */
  key: string;
  label: string;
  spocs: number;
  clients: number;
}
interface BreakdownRow extends Breakdown {
  dim: "category" | "state" | "call" | "bu" | "sl";
}

/**
 * SPOCs by client category and SPOCs by state — the two breakdowns beside the cards.
 * Both come back in ONE round trip (Neon is ~190 ms away, so a second query costs more than the
 * work it does) and from the same slice as the cards, so the bars always add up to the headline.
 */
async function spocBreakdowns(where: Prisma.Sql): Promise<{ byCategory: Breakdown[]; byState: Breakdown[]; byCallStatus: Breakdown[]; byBu: Breakdown[]; bySl: Breakdown[] }> {
  const rows = await prisma.$queryRaw<BreakdownRow[]>`
    WITH scoped AS (
      SELECT s.id, s.state, s."clientId", s."callStatus", s."businessUnitId", s."serviceLineId"
      FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId"
      WHERE ${where}
    )
    , per AS (
      -- one row per client first: "how many clients" is then a plain count, not a sort of every SPOC
      SELECT "clientId", COUNT(*) AS n FROM scoped GROUP BY 1
    ), st AS (
      SELECT COALESCE(NULLIF(btrim(state), ''), 'Not recorded') AS label, "clientId", COUNT(*) AS n FROM scoped GROUP BY 1, 2
    )
    SELECT 'category' AS dim,
           COALESCE(l.id, '') AS key,
           COALESCE(NULLIF(btrim(l.label), ''), 'Uncategorised') AS label,
           SUM(per.n)::int AS spocs,
           COUNT(*)::int AS clients
      FROM per
      LEFT JOIN "ClientRegistration" r ON r."clientId" = per."clientId"
      LEFT JOIN "Lookup" l ON l.id = r."categoryId"
     GROUP BY 1, 2, 3
    UNION ALL
    SELECT 'state', label, label, SUM(n)::int, COUNT(*)::int FROM st GROUP BY 1, 2, 3
    UNION ALL
    -- SL2: one bar per call outcome (CASPA's call-status breakdown); SPOCs with none are the card's "no status"
    SELECT 'call', sc."callStatus"::text, sc."callStatus"::text, COUNT(*)::int, COUNT(DISTINCT sc."clientId")::int
      FROM scoped sc WHERE sc."callStatus" IS NOT NULL
     GROUP BY 1, 2, 3
    UNION ALL
    -- the business unit / service line split (names are added by the caller; clients is not used)
    SELECT 'bu', "businessUnitId", "businessUnitId", COUNT(*)::int, 0 FROM scoped GROUP BY 1, 2, 3
    UNION ALL
    SELECT 'sl', "serviceLineId", "serviceLineId", COUNT(*)::int, 0 FROM scoped GROUP BY 1, 2, 3
     ORDER BY 4 DESC, 3`;

  const take = (dim: BreakdownRow["dim"], n = 12) =>
    rows.filter((r) => r.dim === dim).slice(0, n)
      .map(({ key, label, spocs, clients }) => ({ key, label, spocs, clients }));
  return { byCategory: take("category"), byState: take("state"), byCallStatus: take("call", 20), byBu: take("bu", 500), bySl: take("sl", 500) };
}

// ── GET /dashboard/coverage
export const getCoverage = async (req: Request, res: Response) => {
  const q = req.validatedQuery as CoverageQuery;
  const { value, asOf, cached } = await swr(coverageKey(req, q, "summary"), () => computeCoverage(req, q));
  res.json({ success: true, data: { ...value, asOf, cached } });
};

/**
 * Who sees the same numbers: everyone whose grant is ALL shares one entry per filter set
 * (the super-admin "Everyone" view is the 11-second one); anyone narrower gets their own.
 */
function coverageKey(req: Request, q: CoverageQuery, what: string) {
  const wide = req.scope === "ALL";
  return `cov:${req.user.tenantId}:${what}:${wide ? "*" : req.user.id}:${q.owner === "all" ? "*" : req.user.id}:${JSON.stringify(q)}`;
}

/** a view with up to this many clients is asked about by id */
const FEW_CLIENTS = 2000;

async function computeCoverage(req: Request, q: CoverageQuery) {
  const allClients = await clientWhere(req, q);
  const spocs = await spocWhere(req, q);

  // A small view (one person's clients, one search): find its clients once and ask the rest about those ids.
  // The conditions can be heavy — "Priority designations" is 2,744 titles, 121 KB, sent with every one of a dozen questions.
  const [sliceSql, found] = await Promise.all([
    spocSliceSql(req, q),
    prisma.client.findMany({ where: allClients, select: { id: true }, take: FEW_CLIENTS + 1 }),
  ]);
  const few = found.length <= FEW_CLIENTS ? new Set(found.map((c) => c.id)) : null;
  const clients: Prisma.ClientWhereInput = few ? { id: { in: [...few] } } : allClients;

  const [
    stats,
    { byBu, bySl, ...breakdowns },
    totalClients,
    clientsWithSpoc,
    csrAgg,
    csrTop,
    withPrograms,
    withSpentFigure,
    workedClients,
    distinctCategories,
    skillingIds,
    placementIds,
    techIds,
    jobIds,
  ] = await Promise.all([
    // thirteen SPOC-side figures in one round trip — see spocOnePass() above
    spocOnePass(sliceSql),
    // the two mini charts, also one round trip, from the same slice
    spocBreakdowns(sliceSql),
    few ? few.size : prisma.client.count({ where: clients }),
    prisma.client.count({ where: { ...clients, spocs: { some: spocs } } }),
    // CSR spend — the headline figure CASPA leads with (latestSpentRs is the maintained snapshot)
    prisma.clientCsr.aggregate({
      where: { client: clients, latestSpentRs: { not: null } },
      _sum: { latestSpentRs: true },
    }),
    prisma.clientCsr.findMany({
      where: { client: clients, latestSpentRs: { not: null } },
      select: {
        latestSpentRs: true,
        latestFy: true,
        client: { select: { id: true, name: true } },
      },
      orderBy: { latestSpentRs: "desc" },
      take: 10,
    }),
    // programmes coverage: clients that have at least one CSR skilling programme on file
    prisma.client.count({ where: { ...clients, csrPrograms: { some: {} } } }),
    prisma.clientCsr.count({ where: { client: clients, latestSpentRs: { not: null } } }),
    // CASPA cworked: clients with at least one worked SPOC
    prisma.client.count({ where: { AND: [clients, workedClient] } }),
    prisma.clientCompany.groupBy({ by: ["categoryId"], where: { client: clients, categoryId: { not: null } }, _count: true }),
    // CASPA's Programs (clients) chips: the client's Skilling Programs / Placement Execution lists
    programClientIds("skilling"),
    programClientIds("placement"),
    // SL11 — KaaS / TaaS Has / No Tech Stack and Job Stack (a stack report on file)
    programClientIds("tech"),
    programClientIds("job"),
  ]);

  const having = (ids: string[]) =>
    few ? new Set(ids.filter((id) => few.has(id))).size : prisma.client.count({ where: { AND: [clients, { id: { in: ids } }] } });
  // "All clients in scope (with or without a SPOC)" — CASPA's own wording for these chips
  const [withSkilling, withPlacement, withTech, withJob] = await Promise.all([
    having(skillingIds),
    having(placementIds),
    having(techIds),
    having(jobIds),
  ]);

  // names for the ids the group-bys came back with
  const [bus, sls] = await Promise.all([
    prisma.businessUnit.findMany({
      where: { id: { in: byBu.map((r) => r.key) } },
      select: { id: true, name: true, code: true },
    }),
    prisma.serviceLine.findMany({
      where: { id: { in: bySl.map((r) => r.key) } },
      select: { id: true, name: true, code: true },
    }),
  ]);

  return {
      clients: {
        total: totalClients,
        withSpoc: clientsWithSpoc,
        // the number the dashboard exists for: who we cannot reach at all
        withoutSpoc: Math.max(0, totalClients - clientsWithSpoc),
      },
      spocs: {
        total: stats.total,
        uniqueEmails: stats.unique_emails,
        // addresses used by more than one person, and how many SPOC rows that is between them
        duplicateEmails: stats.dup_addrs,
        duplicateRows: stats.dup_rows,
        // SL3 — CASPA's Unique mobiles card: distinct numbers, repeated numbers, rows on them, blanks
        uniqueMobiles: stats.unique_mobiles,
        duplicateMobiles: stats.dup_mobs,
        duplicateMobileRows: stats.dup_mob_rows,
        blankMobiles: stats.blank_mobs,
        perClient: clientsWithSpoc ? Number((stats.total / clientsWithSpoc).toFixed(1)) : 0,
        clientsCovered: stats.clients_covered,
      },
      csr: {
        // only countable because the figures are stored, not scraped per-request
        totalSpentRs: csrAgg._sum.latestSpentRs?.toString() ?? "0",
        clientsWithFigure: withSpentFigure,
        topSpenders: csrTop.map((r) => ({
          id: r.client.id,
          name: r.client.name,
          fy: r.latestFy,
          spentRs: r.latestSpentRs?.toString() ?? "0",
        })),
      },
      programs: {
        withPrograms,
        withoutPrograms: Math.max(0, totalClients - withPrograms),
        withSkilling,
        withoutSkilling: Math.max(0, totalClients - withSkilling),
        withPlacement,
        withoutPlacement: Math.max(0, totalClients - withPlacement),
        withTech,
        withoutTech: Math.max(0, totalClients - withTech),
        withJob,
        withoutJob: Math.max(0, totalClients - withJob),
      },
      worked: {
        clients: workedClients,
        notWorked: Math.max(0, totalClients - workedClients),
        spocs: stats.worked,
        spocsNotWorked: Math.max(0, stats.total - stats.worked),
      },
      // SL2 — CASPA's assignment + call-status cards, over the same filters as everything else
      assignment: {
        clientsAssigned: stats.clients_assigned,
        clientsUnassigned: stats.clients_unassigned,
        spocsAssigned: stats.spocs_assigned,
        spocsUnassigned: stats.spocs_unassigned,
      },
      callStatus: {
        withStatus: stats.with_call_status,
        noStatus: Math.max(0, stats.total - stats.with_call_status),
      },
      // the lead funnel for this slice — drives the one-view's action buttons
      funnel: {
        preMql: stats.pre_mql,
        mql: stats.mql,
        sql: stats.sql_,
        callPriority: stats.call_priority,
      },
      categoriesRepresented: distinctCategories.length,
      reach: {
        email: stats.with_email,
        noEmail: stats.total - stats.with_email,
        mobile: stats.with_phone,
        noMobile: stats.total - stats.with_phone,
        linkedin: stats.with_li,
        noLinkedin: stats.total - stats.with_li,
        emailAndMobile: stats.both,
        anyGap: stats.any_gap,
        waSent: stats.wa_sent,
        waNotSent: Math.max(0, stats.total - stats.wa_sent),
      },
      // the two mini charts beside the cards — same slice as every figure above
      breakdowns,
      byBusinessUnit: byBu
        .map((r) => ({
          id: r.key,
          label: bus.find((b) => b.id === r.key)?.name ?? "Not set",
          code: bus.find((b) => b.id === r.key)?.code ?? null,
          spocs: r.spocs,
        }))
        .sort((a, b) => b.spocs - a.spocs),
      byServiceLine: bySl
        .map((r) => ({
          id: r.key,
          label: sls.find((s) => s.id === r.key)?.name ?? "Not set",
          code: sls.find((s) => s.id === r.key)?.code ?? null,
          spocs: r.spocs,
        }))
        .sort((a, b) => b.spocs - a.spocs),
  };
}

// ── GET /dashboard/coverage/by — one breakdown, counted properly
// CASPA drew these as bars you could click to filter the list. Kept, because a number you can
// open is worth more than a number you can only look at.
export const coverageByQuery = coverageQuery.extend({
  field: z.enum(["category", "state", "designation", "salesStatus", "handler", "businessUnit", "serviceLine"]),
  limit: z.coerce.number().int().min(1).max(50).default(12),
});

// the "SPOCs by …" mini charts — cached like the summary (each group-by is seconds on ~300k rows).
// The builder below writes its answer with res.json in three places; it is handed a stand-in
// response that keeps the data instead of sending it.
export const getCoverageBy = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof coverageByQuery>;
  const { value } = await swr(coverageKey(req, q, "by"), async () => {
    let data: unknown;
    const keep = { json: (body: { data: unknown }) => ((data = body.data), keep) } as unknown as Response;
    await buildCoverageBy(req, keep);
    return data;
  });
  res.json({ success: true, data: value });
};

const buildCoverageBy = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof coverageByQuery>;
  const where = await spocWhere(req, q);

  // state and category live on the client, so those two are grouped there
  if (q.field === "state") {
    const rows = await prisma.clientLocation.groupBy({
      by: ["state"],
      where: { isPrimary: true, isActive: true, client: await clientWhere(req, q) },
      _count: true,
      orderBy: { _count: { state: "desc" } },
      take: q.limit,
    });
    return res.json({
      success: true,
      data: rows.map((r) => ({ key: r.state ?? "", label: r.state || "Not set", count: r._count as number })),
    });
  }

  if (q.field === "category") {
    const rows = await prisma.clientCompany.groupBy({
      by: ["categoryId"],
      where: { client: await clientWhere(req, q) },
      _count: true,
      orderBy: { _count: { categoryId: "desc" } },
      take: q.limit,
    });
    const labels = await prisma.lookup.findMany({
      where: { id: { in: rows.map((r) => r.categoryId).filter((x): x is string => !!x) } },
      select: { id: true, label: true },
    });
    return res.json({
      success: true,
      data: rows.map((r) => ({
        key: r.categoryId ?? "",
        label: labels.find((l) => l.id === r.categoryId)?.label ?? "Not set",
        count: r._count as number,
      })),
    });
  }

  // Prisma cannot type a group-by on a column picked at runtime, and casting through `never`
  // to make it compile would throw away the only thing stopping a typo here. One branch each.
  type Row = { key: string; count: number };
  const rows: Row[] =
    q.field === "designation"
      ? (
          await prisma.clientSpoc.groupBy({
            by: ["designation"],
            where,
            _count: true,
            orderBy: { _count: { designation: "desc" } },
            take: q.limit,
          })
        ).map((r) => ({ key: r.designation ?? "", count: r._count }))
      : q.field === "salesStatus"
        ? (
            await prisma.clientSpoc.groupBy({
              by: ["salesStatusId"],
              where,
              _count: true,
              orderBy: { _count: { salesStatusId: "desc" } },
              take: q.limit,
            })
          ).map((r) => ({ key: r.salesStatusId ?? "", count: r._count }))
        : q.field === "handler"
          ? (
              await prisma.clientSpoc.groupBy({
                by: ["handlerId"],
                where,
                _count: true,
                orderBy: { _count: { handlerId: "desc" } },
                take: q.limit,
              })
            ).map((r) => ({ key: r.handlerId, count: r._count }))
          : q.field === "businessUnit"
            ? (
                await prisma.clientSpoc.groupBy({
                  by: ["businessUnitId"],
                  where,
                  _count: true,
                  orderBy: { _count: { businessUnitId: "desc" } },
                  take: q.limit,
                })
              ).map((r) => ({ key: r.businessUnitId, count: r._count }))
            : (
                await prisma.clientSpoc.groupBy({
                  by: ["serviceLineId"],
                  where,
                  _count: true,
                  orderBy: { _count: { serviceLineId: "desc" } },
                  take: q.limit,
                })
              ).map((r) => ({ key: r.serviceLineId, count: r._count }));

  // turn ids into names
  const ids = rows.map((r) => r.key).filter(Boolean);
  let labels = new Map<string, string>();
  if (q.field === "salesStatus")
    labels = new Map(
      (await prisma.lookup.findMany({ where: { id: { in: ids } }, select: { id: true, label: true } })).map((l) => [l.id, l.label]),
    );
  if (q.field === "handler")
    labels = new Map(
      (await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true } })).map((u) => [
        u.id,
        [u.firstName, u.lastName].filter(Boolean).join(" "),
      ]),
    );
  if (q.field === "businessUnit")
    labels = new Map(
      (await prisma.businessUnit.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((b) => [b.id, b.name]),
    );
  if (q.field === "serviceLine")
    labels = new Map(
      (await prisma.serviceLine.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((s) => [s.id, s.name]),
    );

  res.json({
    success: true,
    data: rows.map((r) => ({
      key: r.key,
      label: r.key ? (labels.get(r.key) ?? r.key) : "Not set",
      count: r.count,
    })),
  });
};

// ── GET /dashboard/coverage/trends — the workspace charts row
// Time series we actually hold, tenant-wide: campaign messages sent (by day, recent),
// meetings (by month), and SPOCs added (by month — the pipeline filling up). CASPA drew
// "Messages sent" / "Daily activity" per record; this is the same idea at dashboard level.
export const getCoverageTrends = async (req: Request, res: Response) => {
  type Bucket = { bucket: string; value: number };
  const tenantId = req.user.tenantId;
  // tenant-wide charts — one entry per tenant, shared by everyone who opens the view
  const { value } = await swr(`cov:${tenantId}:trends`, () => Promise.all([
    prisma.$queryRaw<Bucket[]>`
      SELECT to_char(date_trunc('day', r."sentAt"), 'YYYY-MM-DD') AS bucket, COUNT(*)::int AS value
        FROM "CampaignRecipient" r JOIN "Campaign" c ON c.id = r."campaignId"
       WHERE c."tenantId" = ${tenantId} AND r."sentAt" IS NOT NULL
         AND r."sentAt" >= now() - interval '45 days'
       GROUP BY 1 ORDER BY 1 ASC`,
    prisma.$queryRaw<Bucket[]>`
      SELECT to_char(date_trunc('month', t."dueAt"), 'YYYY-MM') AS bucket, COUNT(*)::int AS value
        FROM "WorkTask" t
       WHERE t."tenantId" = ${tenantId} AND t.kind = 'MEETING' AND t."dueAt" IS NOT NULL
         AND t."dueAt" >= now() - interval '12 months'
       GROUP BY 1 ORDER BY 1 ASC`,
    prisma.$queryRaw<Bucket[]>`
      SELECT to_char(date_trunc('month', s."createdAt"), 'YYYY-MM') AS bucket, COUNT(*)::int AS value
        FROM "ClientSpoc" s
       WHERE s."tenantId" = ${tenantId} AND s."createdAt" >= now() - interval '12 months'
       GROUP BY 1 ORDER BY 1 ASC`,
    // Financial profile — clients per CSR-spend band (this is a CSR CRM; revenue is unfilled,
    // but CSR spend is). Bands in crore (₹1 Cr = 1e7); each client on its latest FY's spend.
    prisma.$queryRaw<Bucket[]>`
      SELECT band AS bucket, COUNT(*)::int AS value FROM (
        SELECT
          CASE
            WHEN r < 1e7 THEN '< ₹1 Cr'
            WHEN r < 5e7 THEN '₹1–5 Cr'
            WHEN r < 1e8 THEN '₹5–10 Cr'
            WHEN r < 5e8 THEN '₹10–50 Cr'
            ELSE '₹50 Cr+'
          END AS band,
          CASE
            WHEN r < 1e7 THEN 1 WHEN r < 5e7 THEN 2 WHEN r < 1e8 THEN 3 WHEN r < 5e8 THEN 4 ELSE 5
          END AS ord
        FROM (
          SELECT DISTINCT ON (f."clientId") f."spentRs"::float8 AS r
            FROM "ClientCsrFinancial" f JOIN "Client" c ON c.id = f."clientId"
           WHERE c."tenantId" = ${tenantId} AND c."deletedAt" IS NULL AND f."spentRs" IS NOT NULL
           ORDER BY f."clientId", f.fy DESC
        ) z
      ) y GROUP BY band, ord ORDER BY ord ASC`,
  ]));
  const [messagesByDay, meetingsByMonth, spocsByMonth, financialBands] = value;
  res.json({ success: true, data: { messagesByDay, meetingsByMonth, spocsByMonth, financialBands } });
};

// ── GET /dashboard/coverage/report — CASPA's "Category Report", same columns
//
//   Client Category | Total Clients | Clients (with SPOC) | SPOCs | Has Email | No Email |
//   Has Mobile | No Mobile | Has Email & Mobile | Has LinkedIn | No LinkedIn
//
// `groupBy` asks what to group by, so the same matrix also cuts by business unit or service
// line — the thing their six separate files each hard-coded one of.
//
// Two grouped queries, whatever the number of rows (it was seven counts PER row, all at once,
// which emptied the connection pool). The SPOC side is the cards' own slice, and the records
// behind a number (…/report/clients, …/report/spocs) are read from the same slice plus the same
// group, so a number and its pop-up cannot disagree. key "" = CASPA's "N/A" row.
export const coverageReportQuery = coverageQuery.extend({
  groupBy: z.enum(["category", "businessUnit", "serviceLine", "state"]).default("category"),
});
type GroupBy = z.infer<typeof coverageReportQuery>["groupBy"];

/** the group a SPOC row (s, c) falls in */
const REPORT_KEY: Record<GroupBy, Prisma.Sql> = {
  category: Prisma.sql`coalesce((SELECT cr."categoryId" FROM "ClientRegistration" cr WHERE cr."clientId" = c.id), '')`,
  businessUnit: Prisma.sql`s."businessUnitId"`,
  serviceLine: Prisma.sql`s."serviceLineId"`,
  state: Prisma.sql`coalesce((SELECT l.state FROM "ClientLocation" l
    WHERE l."clientId" = c.id AND l."isPrimary" AND l."isActive" ORDER BY l.id LIMIT 1), '')`,
};
/** the client itself is in the SPOC's group: a B2B client's SPOC can sit in another unit, and then it is no B2B "client with SPOC" */
const CLIENT_IN_GROUP: Record<GroupBy, Prisma.Sql> = {
  category: Prisma.sql`TRUE`,
  state: Prisma.sql`TRUE`,
  businessUnit: Prisma.sql`c."businessUnitId" = s."businessUnitId"`,
  serviceLine: Prisma.sql`EXISTS (SELECT 1 FROM "ClientServiceLine" il WHERE il."clientId" = c.id AND il."serviceLineId" = s."serviceLineId")`,
};
const SQL_HAS = {
  email: Prisma.sql`(s.email IS NOT NULL AND s.email <> '')`,
  phone: Prisma.sql`(s.phone IS NOT NULL AND s.phone <> '')`,
  linkedin: Prisma.sql`(s."linkedinUrl" IS NOT NULL AND s."linkedinUrl" <> '')`,
};

/** the same group on the client's side ("" = N/A) */
function inReportGroup(groupBy: GroupBy, key: string): Prisma.ClientWhereInput {
  if (groupBy === "businessUnit") return { businessUnitId: key };
  if (groupBy === "serviceLine") return { serviceLines: key ? { some: { serviceLineId: key } } : { none: {} } };
  if (groupBy === "state") {
    const main = { isPrimary: true, isActive: true };
    return { locations: key ? { some: { ...main, state: key } } : { none: { ...main, state: { not: null }, NOT: { state: "" } } } };
  }
  return key ? { company: { categoryId: key } } : { OR: [{ company: null }, { company: { categoryId: null } }] };
}

/** clients per group; whoever is in no group is N/A */
async function clientsPerGroup(req: Request, q: z.infer<typeof coverageReportQuery>): Promise<{ total: number; by: Map<string, number> }> {
  const where = await clientWhere(req, q);
  const groups =
    q.groupBy === "businessUnit"
      ? prisma.client.groupBy({ by: ["businessUnitId"], where, _count: { _all: true } }).then((r) => r.map((x) => [x.businessUnitId, x._count._all] as const))
      : q.groupBy === "serviceLine"
        ? prisma.clientServiceLine.groupBy({ by: ["serviceLineId"], where: { client: where }, _count: { _all: true } }).then((r) => r.map((x) => [x.serviceLineId, x._count._all] as const))
        : q.groupBy === "state"
          ? prisma.clientLocation
              .groupBy({ by: ["state"], where: { isPrimary: true, isActive: true, client: where }, _count: { _all: true } })
              .then((r) => r.map((x) => [x.state, x._count._all] as const))
          : prisma.clientCompany.groupBy({ by: ["categoryId"], where: { client: where }, _count: { _all: true } }).then((r) => r.map((x) => [x.categoryId, x._count._all] as const));
  const [total, none, rows] = await Promise.all([
    prisma.client.count({ where }),
    q.groupBy === "businessUnit" ? Promise.resolve(0) : prisma.client.count({ where: { AND: [where, inReportGroup(q.groupBy, "")] } }),
    groups,
  ]);
  const by = new Map(rows.filter((r): r is readonly [string, number] => !!r[0]));
  if (none) by.set("", none);
  return { total, by };
}

interface ReportStats {
  key: string | null;
  clients: number;
  spocs: number;
  email: number;
  phone: number;
  both: number;
  linkedin: number;
}

export const getCoverageReport = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof coverageReportQuery>;
  const [clients, stats, names] = await Promise.all([
    clientsPerGroup(req, q),
    spocSliceSql(req, q).then(
      (where) => prisma.$queryRaw<ReportStats[]>`
        SELECT x.key, COUNT(*)::int AS spocs,
          (CASE WHEN GROUPING(x.key) = 1 THEN COUNT(DISTINCT x."clientId") ELSE COUNT(DISTINCT x."clientId") FILTER (WHERE x.own) END)::int AS clients,
          COUNT(*) FILTER (WHERE x.e)::int AS email, COUNT(*) FILTER (WHERE x.m)::int AS phone,
          COUNT(*) FILTER (WHERE x.e AND x.m)::int AS both, COUNT(*) FILTER (WHERE x.li)::int AS linkedin
        FROM (
          SELECT s."clientId", ${REPORT_KEY[q.groupBy]} AS key, ${CLIENT_IN_GROUP[q.groupBy]} AS own,
            ${SQL_HAS.email} AS e, ${SQL_HAS.phone} AS m, ${SQL_HAS.linkedin} AS li
          FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId"
          WHERE ${where}
        ) x
        GROUP BY GROUPING SETS ((x.key), ())`,
    ),
    q.groupBy === "businessUnit"
      ? prisma.businessUnit.findMany({ select: { id: true, name: true } }).then((r) => r.map((x) => [x.id, x.name] as const))
      : q.groupBy === "serviceLine"
        ? prisma.serviceLine.findMany({ select: { id: true, name: true } }).then((r) => r.map((x) => [x.id, x.name] as const))
        : q.groupBy === "category"
          ? prisma.lookup.findMany({ where: { type: "CLIENT_CATEGORY" }, select: { id: true, label: true } }).then((r) => r.map((x) => [x.id, x.label] as const))
          : Promise.resolve([] as (readonly [string, string])[]),
  ]);

  const label = new Map<string, string>(names);
  const total = clients.by;
  const byKey = new Map(stats.filter((s) => s.key !== null).map((s) => [s.key!, s]));
  const none: ReportStats = { key: null, clients: 0, spocs: 0, email: 0, phone: 0, both: 0, linkedin: 0 };
  const shape = (key: string, name: string, totalClients: number, s: ReportStats) => ({
    key,
    label: name,
    totalClients,
    clientsWithSpoc: s.clients,
    clientsWithoutSpoc: Math.max(0, totalClients - s.clients),
    spocs: s.spocs,
    hasEmail: s.email,
    noEmail: s.spocs - s.email,
    hasMobile: s.phone,
    noMobile: s.spocs - s.phone,
    hasEmailAndMobile: s.both,
    hasLinkedin: s.linkedin,
    noLinkedin: s.spocs - s.linkedin,
  });
  const rows = [...new Set([...total.keys(), ...byKey.keys()])]
    .map((k) => shape(k, k === "" ? "N/A" : (label.get(k) ?? k), total.get(k) ?? 0, byKey.get(k) ?? none))
    .sort((a, b) => a.label.localeCompare(b.label));
  res.json({
    success: true,
    // the grand row counts each client once, also where a client sits in several groups
    data: { rows, grand: shape("__all", "All", clients.total, stats.find((s) => s.key === null) ?? none) },
  });
};

// ── the records behind one number of the report (CASPA catDrillOverlay) ──
// `key` absent = the "All" row.
export const coverageReportRowsQuery = coverageReportQuery.extend({
  key: z.string().max(200).optional(),
  metric: z
    .enum(["all", "with", "without", "spocs", "hasEmail", "noEmail", "hasMobile", "noMobile", "both", "hasLinkedin", "noLinkedin"])
    .default("spocs"),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
type RowsQuery = z.infer<typeof coverageReportRowsQuery>;

/** clients of one row: all, with a SPOC, or without one; each with its SPOC counts in this slice */
export const getCoverageReportClients = async (req: Request, res: Response) => {
  const q = req.validatedQuery as RowsQuery;
  const [base, slice, people] = await Promise.all([clientWhere(req, q), spocSliceSql(req, q), spocWhere(req, q)]);
  const where = q.key === undefined ? slice : Prisma.sql`${slice} AND ${REPORT_KEY[q.groupBy]} = ${q.key} AND ${CLIENT_IN_GROUP[q.groupBy]}`;
  // no SPOC of this slice (and, by business unit / service line, of this row): the slice's own "both wrong" rule applies
  const noSpoc: Prisma.ClientWhereInput = {
    AND: [
      base,
      ...(q.key === undefined ? [] : [inReportGroup(q.groupBy, q.key)]),
      {
        spocs: {
          none: {
            AND: [
              people,
              { OR: [{ dataFlag: null }, { dataFlag: { not: "BOTH_WRONG" } }] },
              ...(q.key !== undefined && q.groupBy === "businessUnit" ? [{ businessUnitId: q.key }] : []),
              ...(q.key !== undefined && q.groupBy === "serviceLine" ? [{ serviceLineId: q.key }] : []),
            ],
          },
        },
      },
    ],
  };
  const skip = (q.page - 1) * q.limit;
  const [[w], withoutSpoc, top] = await Promise.all([
    q.metric === "without"
      ? Promise.resolve([{ n: 0 }])
      : prisma.$queryRaw<{ n: number }[]>`SELECT COUNT(DISTINCT s."clientId")::int AS n FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId" WHERE ${where}`,
    q.metric === "with" ? Promise.resolve(0) : prisma.client.count({ where: noSpoc }),
    // most SPOCs first (CASPA order)
    q.metric === "without"
      ? Promise.resolve([])
      : prisma.$queryRaw<{ id: string; spocs: number; email: number; mobile: number; both: number }[]>`
          SELECT c.id, COUNT(*)::int AS spocs, COUNT(*) FILTER (WHERE ${SQL_HAS.email})::int AS email,
            COUNT(*) FILTER (WHERE ${SQL_HAS.phone})::int AS mobile, COUNT(*) FILTER (WHERE ${SQL_HAS.email} AND ${SQL_HAS.phone})::int AS both
          FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId" WHERE ${where}
          GROUP BY c.id, c.name ORDER BY 2 DESC, c.name, c.id LIMIT ${q.limit} OFFSET ${skip}`,
  ]);
  const withSpoc = w?.n ?? 0;
  // then the ones without a SPOC, where the page reaches them
  const room = q.metric === "with" ? 0 : q.limit - top.length;
  const rest = room > 0 ? await prisma.client.findMany({ where: noSpoc, select: { id: true }, orderBy: [{ name: "asc" }, { id: "asc" }], skip: Math.max(0, skip - withSpoc), take: room }) : [];
  const page = [...top, ...rest.map((c) => ({ id: c.id, spocs: 0, email: 0, mobile: 0, both: 0 }))];
  const rows = await prisma.client.findMany({
    where: { id: { in: page.map((c) => c.id) } },
    select: { id: true, name: true, legacyCaspaId: true, company: { select: { industry: { select: { label: true } } } } },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  res.json({
    success: true,
    data: {
      total: withSpoc + withoutSpoc,
      withSpoc,
      withoutSpoc,
      rows: page.flatMap((p) => {
        const c = byId.get(p.id);
        return c ? [{ ...p, caspaId: c.legacyCaspaId, name: c.name, industry: c.company?.industry?.label ?? null }] : [];
      }),
    },
  });
};

/** one SPOC as the pop-ups list it (Category Report, Client Summary): CASPA's columns, contacts masked */
export const SPOC_ROW_SELECT = {
  id: true, firstName: true, lastName: true, designation: true, email: true, phone: true, linkedinUrl: true, state: true, pincode: true, distanceKm: true,
  businessUnit: { select: { name: true } },
  serviceLine: { select: { name: true } },
  client: { select: { id: true, name: true, company: { select: { category: { select: { label: true } } } } } },
} satisfies Prisma.ClientSpocSelect;
export const toSpocRow = (raw: Prisma.ClientSpocGetPayload<{ select: typeof SPOC_ROW_SELECT }>, perms: PermissionMap) => {
  const s = toSpocResponse(raw, perms);
  return {
    id: s.id, name: `${s.firstName} ${s.lastName ?? ""}`.trim(), designation: s.designation, email: s.email, phone: s.phone, linkedin: s.linkedinUrl,
    state: s.state, pincode: s.pincode, distanceKm: s.distanceKm === null ? null : Number(s.distanceKm), bu: s.businessUnit.name, sl: s.serviceLine.name,
    client: { id: s.client.id, name: s.client.name, category: s.client.company?.category?.label ?? null },
  };
};

/** SPOCs of one row and one column */
export const getCoverageReportSpocs = async (req: Request, res: Response) => {
  const q = req.validatedQuery as RowsQuery;
  const want: Partial<Record<RowsQuery["metric"], Prisma.Sql>> = {
    hasEmail: SQL_HAS.email,
    noEmail: Prisma.sql`NOT ${SQL_HAS.email}`,
    hasMobile: SQL_HAS.phone,
    noMobile: Prisma.sql`NOT ${SQL_HAS.phone}`,
    both: Prisma.sql`${SQL_HAS.email} AND ${SQL_HAS.phone}`,
    hasLinkedin: SQL_HAS.linkedin,
    noLinkedin: Prisma.sql`NOT ${SQL_HAS.linkedin}`,
  };
  const where = Prisma.join(
    [
      await spocSliceSql(req, q),
      ...(q.key === undefined ? [] : [Prisma.sql`${REPORT_KEY[q.groupBy]} = ${q.key}`]),
      ...(want[q.metric] ? [want[q.metric]!] : []),
    ],
    " AND ",
  );
  const [ids, [count]] = await Promise.all([
    prisma.$queryRaw<{ id: string }[]>`
      SELECT s.id FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId" WHERE ${where}
      ORDER BY c.name, s."firstName", s.id LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
    prisma.$queryRaw<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId" WHERE ${where}`,
  ]);
  const rows = await prisma.clientSpoc.findMany({ where: { id: { in: ids.map((r) => r.id) } }, select: SPOC_ROW_SELECT });
  const byId = new Map(rows.map((r) => [r.id, r]));
  res.json({
    success: true,
    data: {
      total: count?.n ?? 0,
      rows: ids.flatMap(({ id }) => {
        const raw = byId.get(id);
        if (!raw) return [];
        return [toSpocRow(raw, req.permissions ?? {})];
      }),
    },
  });
};

// ── GET /dashboard/coverage/spoc-summary — SL1, CASPA's 🎯 SPOC Summary (b2ispoc_handleSpocSummary)
// One row per designation, or per role, over the same slice as the cards: SPOCs, distinct clients,
// and how many have / lack an email, a mobile, a LinkedIn. The total's client count is its own
// DISTINCT, not a sum of the rows — one client can have SPOCs under several designations.
export const spocSummaryQuery = coverageQuery.extend({
  groupBy: z.enum(["designation", "role"]).default("designation"),
  limit: z.coerce.number().int().min(1).max(2000).default(500),
});

interface SummaryRow {
  group_value: string;
  group_label: string;
  total: number;
  clients: number;
  has_email: number;
  has_mobile: number;
  has_linkedin: number;
}

export const getSpocSummary = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof spocSummaryQuery>;
  const where = await spocSliceSql(req, q);
  const has = (col: string) => Prisma.raw(`COUNT(*) FILTER (WHERE btrim(coalesce(s."${col}", '')) <> '')::int`);
  // designation: the free text as typed (trimmed); role: the SPOC's role-category pick-list value
  const [key, label, join] =
    q.groupBy === "role"
      ? [Prisma.sql`coalesce(rl.id, '')`, Prisma.sql`coalesce(rl.label, '')`, Prisma.sql`LEFT JOIN "Lookup" rl ON rl.id = s."roleCategoryId"`]
      : [Prisma.sql`btrim(coalesce(s.designation, ''))`, Prisma.sql`btrim(coalesce(s.designation, ''))`, Prisma.empty];

  const [rows, totals] = await Promise.all([
    prisma.$queryRaw<SummaryRow[]>`
      SELECT ${key} AS group_value, ${label} AS group_label, COUNT(*)::int AS total, COUNT(DISTINCT s."clientId")::int AS clients,
        ${has("email")} AS has_email, ${has("phone")} AS has_mobile, ${has("linkedinUrl")} AS has_linkedin
      FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId" ${join}
      WHERE ${where}
      GROUP BY 1, 2 ORDER BY 3 DESC, 2 LIMIT ${q.limit}`,
    prisma.$queryRaw<(Omit<SummaryRow, "group_value" | "group_label"> & { groups: number })[]>`
      SELECT COUNT(*)::int AS total, COUNT(DISTINCT s."clientId")::int AS clients,
        ${has("email")} AS has_email, ${has("phone")} AS has_mobile, ${has("linkedinUrl")} AS has_linkedin,
        COUNT(DISTINCT ${key})::int AS groups
      FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId" ${join}
      WHERE ${where}`,
  ]);
  const shape = (r: Omit<SummaryRow, "group_value" | "group_label">) => ({
    total: r.total,
    clients: r.clients,
    hasEmail: r.has_email,
    noEmail: r.total - r.has_email,
    hasMobile: r.has_mobile,
    noMobile: r.total - r.has_mobile,
    hasLinkedin: r.has_linkedin,
    noLinkedin: r.total - r.has_linkedin,
  });
  const t = totals[0] ?? { total: 0, clients: 0, has_email: 0, has_mobile: 0, has_linkedin: 0, groups: 0 };
  res.json({
    success: true,
    data: {
      groupBy: q.groupBy,
      groupCount: t.groups,
      truncated: t.groups > rows.length,
      groups: rows.map((r) => ({ value: r.group_value, label: r.group_label || "N/A", ...shape(r) })),
      totals: shape(t),
    },
  });
};
