// File: spocActivityDashboard.controller.ts
// Path: src/controller/spocActivityDashboard.controller.ts
//
// CASPA 📋 SPOC Activity dashboard (spoc_activity_dashboard.php): calls, comments, tasks, mails and meetings
// logged against the SPOCs you can see, across people and service lines.
//   GET /spoc-activity          cards, service-line tabs, charts, the people tables, call-back list, filter
//                               options and one page of SPOC rows — all under the same filters
//   GET /spoc-activity/clients  the clients behind "Total clients" (in scope; with / without SPOCs), 100 at a time
//   GET /spoc-activity/export   CSV of every filtered SPOC (super admins — CASPA: admins only)
//
// sift's data for CASPA's JSON logs on tbl_spoc_list:
//   s_comment → ClientNote(spocId) · s_tasks → WorkTask TASK/CALL (OPEN / IN_PROGRESS / DONE)
//   s_emails → ClientActivity INTERACTION_LOGGED meta.kind=email_mark · s_call_history → SpocCallEvent
//   tbl_spoc_meeting → WorkTask MEETING · call_status → ClientSpoc.callStatus (old Yes / No = callConnected)
//   spoc_by (Added by) → handler · assign_sales → ClientAssignment SALES · assign_to (Dev team) → DEVELOPER
// Scope = sift's SPOC visibility (who may see which SPOC). Non-wide users (a scope narrower than everyone)
// see only entries logged by the people in their scope in the person tables, as CASPA's "own entries".
// Last activity = the newest comment / task / mail mark / call / meeting / status change on the SPOC (CASPA
// read updated_at, which sift also bumps on imports — that would make every SPOC look "active today").
// The figures are built once into a temp table and kept 15 minutes per person + filters, as CASPA does. Rows are kept
// apart from them, ten pages at a time: turning a page or sorting does not count everything again.

import { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { associateSpocSql, resolveScopeUserIds } from "@/services/scope.service";
import { ApiError } from "@/utils/httpError";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PAGE = 50;
const BLOCK = 10 * PAGE;
const CALL_STATUSES = [
  "NO_ANSWER", "BUSY", "SWITCHED_OFF", "WRONG_NUMBER", "NUMBER_NOT_AVAILABLE", "CONNECTED_NOT_RELEVANT",
  "CONNECTED_ASK_TO_CALL_LATER", "CONNECTED_INTERESTED", "CONNECTED_MEETING_REQUESTED", "MEETING_FIXED",
  "EMAIL_PROPOSAL_REQUESTED", "FOLLOW_UP_REQUIRED", "NOT_INTERESTED", "REFERRED_TO_ANOTHER_SPOC", "DATA_CORRECTION_REQUIRED",
] as const;
/** CASPA $SAD_CALL_GROUPS */
const GROUPS: Record<string, string[]> = {
  positive: ["CONNECTED_INTERESTED", "CONNECTED_MEETING_REQUESTED", "MEETING_FIXED", "EMAIL_PROPOSAL_REQUESTED"],
  followup: ["CONNECTED_ASK_TO_CALL_LATER", "FOLLOW_UP_REQUIRED", "REFERRED_TO_ANOTHER_SPOC"],
  unreached: ["NO_ANSWER", "BUSY", "SWITCHED_OFF", "WRONG_NUMBER", "NUMBER_NOT_AVAILABLE", "DATA_CORRECTION_REQUIRED"],
  negative: ["CONNECTED_NOT_RELEVANT", "NOT_INTERESTED"],
};
/** CASPA $SAD_DEV_TEAM: the dev team of each service line — devs whose name starts a word with one of these.
 *  sift has no service line on the developers yet; a line not listed shows every dev of the client. */
const DEV_TEAM: Record<string, string[]> = { CSR: ["amruta", "vinutha"], KAAS: ["gagan"], TAAS: ["nayana"] };
const devMatch = () =>
  Prisma.raw(`CASE l.code ${Object.entries(DEV_TEAM)
    .map(([k, v]) => `WHEN '${k}' THEN lower(u."firstName" || ' ' || coalesce(u."lastName", '')) ~ '(^|[^a-z])(${v.join("|")})'`)
    .join(" ")} ELSE true END`);
/** CASPA $SAD_CALLBACK */
const CALLBACK = ["NO_ANSWER", "BUSY", "SWITCHED_OFF"];
const HAS = ["comments", "topen", "tinprog", "tclosed", "emails", "meetings", "calls", "csset"] as const;
const SORTS = {
  last: Prisma.raw("t.last_activity"), name: Prisma.raw("t.name"), client: Prisma.raw("t.client_name"),
  line: Prisma.raw("t.sl"), ccat: Prisma.raw("t.ccat"), ind: Prisma.raw("t.industry"), com: Prisma.raw("t.n_com"),
  task: Prisma.raw("t.n_task"), mail: Prisma.raw("t.n_mail"), meet: Prisma.raw("t.n_meet"), call: Prisma.raw("t.n_calls"),
  cs: Prisma.raw("t.cs"), ss: Prisma.raw("t.ss"),
} as const;

// repeated (?cstatus=a&cstatus=b) or comma-joined (?cstatus=a,b — the page's URL form)
const list = z.preprocess(
  (v) => (v == null || v === "" ? [] : (Array.isArray(v) ? v : [v]).flatMap((x) => String(x).split(",")).filter(Boolean)),
  z.array(z.string().trim().max(200)),
);
export const spocActivityQuery = z.object({
  sl: z.string().trim().max(20).optional(),
  addedBy: z.string().uuid().optional(),
  asales: z.string().uuid().optional(),
  sstatus: z.string().trim().max(100).optional(),
  cstatus: list,
  cgroup: z.enum(["positive", "followup", "unreached", "negative", "other", "none"]).optional(),
  ccat: z.string().trim().max(100).optional(),
  client: z.string().uuid().optional(),
  desig: z.string().trim().max(300).optional(),
  state: z.string().trim().max(100).optional(),
  role: z.string().trim().max(100).optional(),
  activity: z.enum(["with", "without"]).optional(),
  has: z.enum(HAS).optional(),
  q: z.string().trim().max(200).optional(),
  from: z.string().regex(DAY).optional(),
  to: z.string().regex(DAY).optional(),
  chgBy: z.string().uuid().optional(),
  chgSt: z.enum(CALL_STATUSES).optional(),
  chgDev: z.string().trim().max(40).optional(), // dev user id, or __none
  sort: z.enum(Object.keys(SORTS) as [keyof typeof SORTS, ...(keyof typeof SORTS)[]]).default("last"),
  dir: z.enum(["asc", "desc"]).default("desc"),
  page: z.coerce.number().int().min(1).default(1),
});
type Q = z.infer<typeof spocActivityQuery>;
type Tx = Prisma.TransactionClient;

const istDate = (col: string) => Prisma.raw(`((${col}) AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date`);
const n = (v: unknown) => Number(v ?? 0);
const cgroupSql = () => {
  const parts = Object.entries(GROUPS).map(([g, l]) => `WHEN s."callStatus"::text IN (${l.map((x) => `'${x}'`).join(",")}) THEN '${g}'`);
  return Prisma.raw(`CASE WHEN s."callStatus" IS NULL AND s."callConnected" IS NULL THEN 'none' ${parts.join(" ")} ELSE 'other' END`);
};

/** who is looking: scope user ids (null = everyone) */
async function who(req: Request) {
  const ids = await resolveScopeUserIds(req.user, req.scope!);
  return { ids, wide: ids === null };
}

/** the line's name as CASPA writes it */
const SL_NAME = Prisma.sql`(CASE sl.code WHEN 'KAAS' THEN 'KaaS' WHEN 'TAAS' THEN 'TaaS' ELSE coalesce(sl.code, sl.name) END)`;

/** the per-SPOC table for the viewer's scope, as a temp table "sad_t" */
async function buildBase(tx: Tx, req: Request, ids: string[] | null) {
  const tenant = req.user.tenantId;
  const scope = ids ? Prisma.sql`AND ${req.scope === "ASSIGNED_CLIENTS" ? associateSpocSql(ids) : Prisma.sql`s."handlerId" = ANY(${ids})`}` : Prisma.empty;
  await tx.$executeRaw`DROP TABLE IF EXISTS sad_t`;
  await tx.$executeRaw`
    CREATE TEMP TABLE sad_t ON COMMIT DROP AS
    WITH sp AS (
      SELECT s.id FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId"
      WHERE s."tenantId" = ${tenant} AND s."isActive" = true AND c."deletedAt" IS NULL
        AND (s."dataFlag" IS NULL OR s."dataFlag" <> 'BOTH_WRONG') ${scope}
    ),
    notes AS (SELECT "spocId" id, count(*) n, max("createdAt") at FROM "ClientNote" WHERE "spocId" IN (SELECT id FROM sp) GROUP BY 1),
    tasks AS (
      SELECT "spocId" id,
        count(*) FILTER (WHERE kind <> 'MEETING') n,
        count(*) FILTER (WHERE kind <> 'MEETING' AND status = 'OPEN') o,
        count(*) FILTER (WHERE kind <> 'MEETING' AND status = 'IN_PROGRESS') p,
        count(*) FILTER (WHERE kind <> 'MEETING' AND status = 'DONE') d,
        count(*) FILTER (WHERE kind = 'MEETING') m,
        max(greatest("createdAt", coalesce("closedAt", "createdAt"))) at
      FROM "WorkTask" WHERE "spocId" IN (SELECT id FROM sp) GROUP BY 1),
    mails AS (
      SELECT "spocId" id, count(*) n, max("createdAt") at FROM "ClientActivity"
      WHERE "spocId" IN (SELECT id FROM sp) AND type = 'INTERACTION_LOGGED' AND meta->>'kind' = 'email_mark' GROUP BY 1),
    calls AS (
      SELECT "spocId" id, count(*) FILTER (WHERE "prevStatus" IS DISTINCT FROM status) n, max("occurredAt") at
      FROM "SpocCallEvent" WHERE "spocId" IN (SELECT id FROM sp) GROUP BY 1),
    csr AS (
      SELECT DISTINCT ON ("clientId") "clientId" id, "spentRs" v FROM "ClientCsrFinancial"
      WHERE "spentRs" IS NOT NULL ORDER BY "clientId", fy DESC),
    devs AS (
      -- the dev team per client AND service line (CASPA $SAD_DEV_TEAM); a line not in DEV_TEAM shows every dev ('*')
      SELECT a."clientId" id, l.code, array_agg(a."userId" ORDER BY u."firstName") ids,
        string_agg(trim(u."firstName" || ' ' || coalesce(u."lastName", '')), ', ' ORDER BY u."firstName") names
      FROM "ClientAssignment" a JOIN "User" u ON u.id = a."userId"
      CROSS JOIN (VALUES ${Prisma.join([...Object.keys(DEV_TEAM), "*"].map((k) => Prisma.sql`(${k})`))}) l(code)
      WHERE a."endedAt" IS NULL AND a.role = 'DEVELOPER' AND ${devMatch()}
      GROUP BY 1, 2),
    sales AS (
      SELECT "clientId" id, array_agg(DISTINCT "userId") ids FROM "ClientAssignment"
      WHERE "endedAt" IS NULL AND role = 'SALES' GROUP BY 1)
    SELECT s.id, s."clientId" client_id,
      trim(s."firstName" || ' ' || coalesce(s."lastName", '')) AS name,
      coalesce(s.designation, '') designation, coalesce(s.email, '') email, coalesce(s.phone, '') phone,
      coalesce(s.state, '') state, s."roleCategoryId" role_id, coalesce(rl.label, '') role,
      s."salesStatusId" ss_id, coalesce(ssl.label, '') ss,
      CASE WHEN s."callStatus" IS NOT NULL THEN s."callStatus"::text
           WHEN s."callConnected" = true THEN 'YES_OLD' WHEN s."callConnected" = false THEN 'NO_OLD' ELSE '' END cs,
      ${cgroupSql()} cgroup,
      s."handlerId" handler_id, trim(h."firstName" || ' ' || coalesce(h."lastName", '')) added_by,
      c.name client_name, co."categoryId" ccat_id, coalesce(cat.label, '') ccat, coalesce(ind.label, '') industry,
      csr.v csr_spent,
      ${SL_NAME} sl,
      coalesce(loc.city, loc.name, '') loc, s."distanceKm" dist,
      coalesce(nt.n, 0)::int n_com, coalesce(tk.n, 0)::int n_task, coalesce(tk.o, 0)::int t_open,
      coalesce(tk.p, 0)::int t_inprog, coalesce(tk.d, 0)::int t_closed, coalesce(ml.n, 0)::int n_mail,
      coalesce(tk.m, 0)::int n_meet, coalesce(cl.n, 0)::int n_calls,
      coalesce(dv.ids, '{}') dev_ids, coalesce(dv.names, '') dev_names, coalesce(sa.ids, '{}') sales_ids,
      greatest(nt.at, tk.at, ml.at, cl.at, s."callStatusAt") last_activity
    FROM sp JOIN "ClientSpoc" s ON s.id = sp.id
    JOIN "Client" c ON c.id = s."clientId"
    JOIN "User" h ON h.id = s."handlerId"
    LEFT JOIN "ServiceLine" sl ON sl.id = s."serviceLineId"
    LEFT JOIN "Lookup" rl ON rl.id = s."roleCategoryId"
    LEFT JOIN "Lookup" ssl ON ssl.id = s."salesStatusId"
    LEFT JOIN "ClientRegistration" co ON co."clientId" = c.id
    LEFT JOIN "Lookup" cat ON cat.id = co."categoryId"
    LEFT JOIN "Lookup" ind ON ind.id = co."industryId"
    LEFT JOIN "ClientLocation" loc ON loc.id = s."locationId"
    LEFT JOIN notes nt ON nt.id = s.id LEFT JOIN tasks tk ON tk.id = s.id
    LEFT JOIN mails ml ON ml.id = s.id LEFT JOIN calls cl ON cl.id = s.id
    LEFT JOIN csr ON csr.id = c.id LEFT JOIN devs dv ON dv.id = c.id AND dv.code = (CASE WHEN sl.code = ANY(${Object.keys(DEV_TEAM)}) THEN sl.code ELSE '*' END) LEFT JOIN sales sa ON sa.id = c.id`;
  await tx.$executeRaw`ANALYZE sad_t (id, client_id, handler_id, cs)`;
}

const ACT = Prisma.sql`(t.n_com + t.n_task + t.n_mail + t.n_meet + t.n_calls > 0 OR t.cs <> '')`;
const HAS_SQL: Record<(typeof HAS)[number], Prisma.Sql> = {
  comments: Prisma.sql`t.n_com > 0`, topen: Prisma.sql`t.t_open > 0`, tinprog: Prisma.sql`t.t_inprog > 0`,
  tclosed: Prisma.sql`t.t_closed > 0`, emails: Prisma.sql`t.n_mail > 0`, meetings: Prisma.sql`t.n_meet > 0`,
  calls: Prisma.sql`t.n_calls > 0`, csset: Prisma.sql`t.cs <> ''`,
};

/** CASPA $w_all (+ sl unless skipSl). Returns a WHERE body over alias t. */
function filtersSql(req: Request, q: Q, ids: string[] | null, skipSl = false): Prisma.Sql {
  const w: Prisma.Sql[] = [Prisma.sql`true`];
  if (q.asales) w.push(Prisma.sql`${q.asales} = ANY(t.sales_ids)`);
  if (q.addedBy) w.push(Prisma.sql`t.handler_id = ${q.addedBy}`);
  if (q.sstatus) w.push(q.sstatus === "__none" ? Prisma.sql`t.ss_id IS NULL` : Prisma.sql`t.ss_id = ${q.sstatus}`);
  if (q.cstatus.length) {
    const vals = q.cstatus.map((v) => (v === "__none" ? "" : v));
    w.push(Prisma.sql`t.cs = ANY(${vals})`);
  }
  if (q.cgroup) w.push(Prisma.sql`t.cgroup = ${q.cgroup}`);
  if (q.client) w.push(Prisma.sql`t.client_id = ${q.client}`);
  if (q.ccat) w.push(q.ccat === "__none" ? Prisma.sql`t.ccat_id IS NULL` : Prisma.sql`t.ccat_id = ${q.ccat}`);
  if (q.desig) w.push(Prisma.sql`t.designation = ${q.desig}`);
  if (q.state) w.push(Prisma.sql`t.state = ${q.state}`);
  if (q.role) w.push(Prisma.sql`t.role_id = ${q.role}`);
  if (q.has) w.push(HAS_SQL[q.has]);
  if (q.activity === "with") w.push(ACT);
  if (q.activity === "without") w.push(Prisma.sql`NOT ${ACT}`);
  if (q.q) {
    const like = `%${q.q}%`;
    // a contact this person may not see cannot be found by typing it either
    const contact = req.permissions?.["spocs.view_contact"] ? Prisma.sql`OR t.email ILIKE ${like} OR t.phone ILIKE ${like}` : Prisma.empty;
    w.push(Prisma.sql`(t.name ILIKE ${like} OR t.client_name ILIKE ${like} ${contact})`);
  }
  if (q.from) w.push(Prisma.sql`${istDate("t.last_activity")} >= ${q.from}::date`);
  if (q.to) w.push(Prisma.sql`${istDate("t.last_activity")} <= ${q.to}::date`);
  if (q.sl && !skipSl) w.push(Prisma.sql`t.sl = ${q.sl}`);
  // links from the Call Status Change History table: exactly the SPOCs counted in that cell
  if (q.chgDev) w.push(q.chgDev === "__none" ? Prisma.sql`cardinality(t.dev_ids) = 0` : Prisma.sql`${q.chgDev} = ANY(t.dev_ids)`);
  if (q.chgBy || q.chgSt) {
    const ev = [Prisma.sql`e."spocId" = t.id`, Prisma.sql`e."prevStatus" IS DISTINCT FROM e.status`];
    if (q.chgBy) ev.push(Prisma.sql`e."calledById" = ${q.chgBy}`);
    if (q.chgSt) ev.push(Prisma.sql`e.status::text = ${q.chgSt}`);
    if (q.from) ev.push(Prisma.sql`${istDate('e."occurredAt"')} >= ${q.from}::date`);
    if (q.to) ev.push(Prisma.sql`${istDate('e."occurredAt"')} <= ${q.to}::date`);
    if (ids) ev.push(Prisma.sql`e."calledById" = ANY(${ids})`);
    w.push(Prisma.sql`EXISTS (SELECT 1 FROM "SpocCallEvent" e WHERE ${Prisma.join(ev, " AND ")})`);
  }
  return Prisma.join(w, " AND ");
}

const names = async (ids: string[]) => {
  const us = ids.length
    ? await prisma.user.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, firstName: true, lastName: true } })
    : [];
  return new Map(us.map((u) => [u.id, `${u.firstName} ${u.lastName ?? ""}`.trim()]));
};

/** the SPOCs of this person's view as a condition on "ClientSpoc" s (the rows of sad_t), in one service line if asked */
const spocSql = (req: Request, ids: string[] | null, sl?: string) => Prisma.sql`
  s."isActive" = true AND (s."dataFlag" IS NULL OR s."dataFlag" <> 'BOTH_WRONG')
  ${ids ? Prisma.sql`AND ${req.scope === "ASSIGNED_CLIENTS" ? associateSpocSql(ids) : Prisma.sql`s."handlerId" = ANY(${ids})`}` : Prisma.empty}
  ${sl ? Prisma.sql`AND s."serviceLineId" IN (SELECT sl.id FROM "ServiceLine" sl WHERE ${SL_NAME} = ${sl})` : Prisma.empty}`;

/** CASPA $SAD_CL_WHERE: clients assigned to them or with a SPOC of theirs (wide: every client), in the picked category */
const clientsSql = (req: Request, q: Q, ids: string[] | null) => Prisma.sql`
  c."tenantId" = ${req.user.tenantId} AND c."deletedAt" IS NULL
  ${ids
    ? Prisma.sql`AND (EXISTS (SELECT 1 FROM "ClientAssignment" a WHERE a."clientId" = c.id AND a."userId" = ANY(${ids}) AND a."endedAt" IS NULL)
        OR EXISTS (SELECT 1 FROM "ClientSpoc" s WHERE s."clientId" = c.id AND ${spocSql(req, ids)}))`
    : Prisma.empty}
  ${!q.ccat ? Prisma.empty : q.ccat === "__none" ? Prisma.sql`AND co."categoryId" IS NULL` : Prisma.sql`AND co."categoryId" = ${q.ccat}`}`;
const withSpocSql = (req: Request, q: Q, ids: string[] | null) =>
  Prisma.sql`EXISTS (SELECT 1 FROM "ClientSpoc" s WHERE s."clientId" = c.id AND ${spocSql(req, ids, q.sl)})`;

// CASPA caches the heavy figures per user + filters for 15 minutes ("↻ Refresh now" = nocache=1)
type Row = Record<string, unknown>;
type Group = { k: string; a: string | null; b: string | null; c: string | null; n: bigint; at: Date | null };
const OPTIONS = new Map<string, { at: number; rows: Group[] }>();
const FIGURES = new Map<string, { at: number; data: Awaited<ReturnType<typeof figures>> }>();
const ROWS = new Map<string, { at: number; rows: Row[] }>();
const TTL = 15 * 60_000;
const keep = <T>(m: Map<string, T>, k: string, v: T, max: number) => {
  while (m.size >= max) m.delete(m.keys().next().value as string);
  m.set(k, v);
};
/** a row as the screen gets it: no working columns, and no contact for a person who may not see it */
const clean = (req: Request, { k: _k, dev_ids: _d, sales_ids: _s, ...r }: Row): Row =>
  req.permissions?.["spocs.view_contact"] ? r : { ...r, email: "", phone: "" };
const DEVS = Prisma.sql`unnest(CASE WHEN cardinality(t.dev_ids) = 0 THEN ARRAY['']::text[] ELSE t.dev_ids END)`;

/** the cards, tabs, charts, people tables, call-back list and filter options; reads sad_t (buildBase) and makes sad_f */
async function figures(tx: Tx, req: Request, q: Q, ids: string[] | null, wide: boolean) {
  const mine = (col: string) => (ids ? Prisma.sql`AND ${Prisma.raw(col)} = ANY(${ids})` : Prisma.empty);
  const inRange = (col: string) =>
    Prisma.sql`${q.from ? Prisma.sql`AND ${istDate(col)} >= ${q.from}::date` : Prisma.empty} ${q.to ? Prisma.sql`AND ${istDate(col)} <= ${q.to}::date` : Prisma.empty}`;
  const realChange = Prisma.sql`e."prevStatus" IS DISTINCT FROM e.status ${inRange('e."occurredAt"')} ${mine('e."calledById"')}`;

  const out = await (async () => {
      const W = filtersSql(req, q, ids);
      const WALL = filtersSql(req, q, ids, true);
      await tx.$executeRaw`CREATE TEMP TABLE sad_f ON COMMIT DROP AS SELECT t.* FROM sad_t t WHERE ${W}`;
      // the cards
      const [cards = {}] = await tx.$queryRaw<Record<string, unknown>[]>`
        SELECT count(*) total, count(*) FILTER (WHERE ${ACT}) with_act, count(DISTINCT t.client_id) clients_spoc,
          sum(t.n_com) comments, sum(t.t_open) t_open, sum(t.t_inprog) t_inprog, sum(t.t_closed) t_closed,
          sum(t.n_mail) emails, sum(t.n_meet) meetings, sum(t.n_calls) calls,
          count(*) FILTER (WHERE t.cgroup <> 'none') cs_set,
          count(*) FILTER (WHERE t.cgroup = 'positive') cs_positive, count(*) FILTER (WHERE t.cgroup = 'followup') cs_followup,
          count(*) FILTER (WHERE t.cgroup = 'unreached') cs_unreached, count(*) FILTER (WHERE t.cgroup = 'negative') cs_negative,
          count(*) FILTER (WHERE t.cgroup = 'other') cs_other
        FROM sad_f t`;

      // every small grouped list in one round trip: k = which list
      const groups = await tx.$queryRaw<Group[]>`
        WITH busy AS MATERIALIZED (SELECT t.id FROM sad_f t WHERE ${ACT}) -- the few thousand SPOCs that have entries at all
        SELECT 'line' k, t.sl a, NULL b, NULL c, count(*) n, NULL::timestamp at FROM sad_t t WHERE ${WALL} GROUP BY 2
        UNION ALL SELECT 'month', to_char(${istDate("t.last_activity")}, 'YYYY-MM'), NULL, NULL, count(*), NULL FROM sad_f t
          WHERE t.last_activity >= date_trunc('month', now()) - interval '11 months' GROUP BY 2
        UNION ALL SELECT 'cs', t.cs, NULL, NULL, count(*), NULL FROM sad_f t GROUP BY 2
        UNION ALL SELECT 'sbdev', t.handler_id, d, NULL, count(*), NULL FROM sad_f t CROSS JOIN LATERAL ${DEVS} d GROUP BY 2, 3
        UNION ALL SELECT 'emp', a, t.cs, NULL, count(*), NULL FROM sad_f t
          CROSS JOIN LATERAL unnest(${wide ? Prisma.sql`t.sales_ids` : Prisma.sql`ARRAY[${req.user.id}]::text[]`}) a GROUP BY 2, 3
        UNION ALL SELECT 'chg', e."calledById", d, e.status::text, count(DISTINCT e."spocId"), NULL
          FROM "SpocCallEvent" e JOIN sad_f t ON t.id = e."spocId" CROSS JOIN LATERAL ${DEVS} d WHERE ${realChange} GROUP BY 2, 3, 4
        UNION ALL SELECT 'chgtot', NULL, NULL, e.status::text, count(DISTINCT e."spocId"), NULL
          FROM "SpocCallEvent" e JOIN sad_f t ON t.id = e."spocId" WHERE ${realChange} GROUP BY 4
        UNION ALL SELECT 'act', x.uid, x.kind, NULL, sum(x.n), max(x.at) FROM (
            SELECT 'c' kind, x."authorId" uid, count(*) n, max(x."createdAt") at FROM "ClientNote" x
              WHERE x."spocId" IN (SELECT id FROM busy) ${inRange('x."createdAt"')} ${mine('x."authorId"')} GROUP BY 1, 2
            UNION ALL SELECT 't', x."createdById", count(*), max(x."createdAt") FROM "WorkTask" x
              WHERE x."spocId" IN (SELECT id FROM busy) AND x.kind <> 'MEETING' ${inRange('x."createdAt"')} ${mine('x."createdById"')} GROUP BY 1, 2
            UNION ALL SELECT 'e', x."actorId", count(*), max(x."createdAt") FROM "ClientActivity" x
              WHERE x."spocId" IN (SELECT id FROM busy) AND x.type = 'INTERACTION_LOGGED' AND x.meta->>'kind' = 'email_mark'
              AND x."actorId" IS NOT NULL ${inRange('x."createdAt"')} ${mine('x."actorId"')} GROUP BY 1, 2
            UNION ALL SELECT 'k', e."calledById", count(*), max(e."occurredAt") FROM "SpocCallEvent" e
              WHERE e."spocId" IN (SELECT id FROM busy) AND ${realChange} GROUP BY 1, 2
          ) x GROUP BY 2, 3
        UNION ALL SELECT 'mailspocs', x."actorId", NULL, NULL, count(DISTINCT x."spocId"), NULL FROM "ClientActivity" x
          WHERE x."spocId" IN (SELECT id FROM busy) AND x.type = 'INTERACTION_LOGGED' AND x.meta->>'kind' = 'email_mark'
          AND x."actorId" IS NOT NULL ${inRange('x."createdAt"')} ${mine('x."actorId"')} GROUP BY 2
        UNION ALL SELECT 'cb', t.cs, NULL, NULL, count(*), NULL FROM sad_t t WHERE t.cs = ANY(${CALLBACK})
          ${wide ? Prisma.sql`AND t.handler_id = ${req.user.id}` : Prisma.empty} ${q.sl ? Prisma.sql`AND t.sl = ${q.sl}` : Prisma.empty} GROUP BY 2`;
      // what the filters offer: the whole view whatever is picked, so once per person is enough
      let options = OPTIONS.get(req.user.id);
      if (!options || Date.now() - options.at > TTL) {
        options = { at: Date.now(), rows: await tx.$queryRaw<Group[]>`
        (SELECT 'desig' k, t.designation a, NULL b, NULL c, count(*) n, NULL::timestamp at FROM sad_t t WHERE t.designation <> '' GROUP BY 2 ORDER BY 5 DESC LIMIT 2000)
        UNION ALL SELECT 'state', t.state, NULL, NULL, count(*), NULL FROM sad_t t WHERE t.state <> '' GROUP BY 2
        UNION ALL SELECT 'ss', t.ss_id, t.ss, NULL, count(*), NULL FROM sad_t t WHERE t.ss_id IS NOT NULL GROUP BY 2, 3
        UNION ALL SELECT 'role', t.role_id, t.role, NULL, count(*), NULL FROM sad_t t WHERE t.role_id IS NOT NULL GROUP BY 2, 3
        UNION ALL SELECT 'ccat', t.ccat_id, t.ccat, NULL, count(*), NULL FROM sad_t t WHERE t.ccat_id IS NOT NULL GROUP BY 2, 3
        UNION ALL SELECT 'by', t.handler_id, t.added_by, NULL, count(*), NULL FROM sad_t t GROUP BY 2, 3
        UNION ALL SELECT 'asales', a, NULL, NULL, count(*), NULL FROM sad_t t CROSS JOIN LATERAL unnest(t.sales_ids) a GROUP BY 2` };
        keep(OPTIONS, req.user.id, options, 300);
      }

      // 🔔 call back (own SPOCs; wide viewers: the ones they added)
      const callback = await tx.$queryRaw<Row[]>`
        SELECT t.* FROM sad_t t WHERE t.cs = ANY(${CALLBACK})
          ${wide ? Prisma.sql`AND t.handler_id = ${req.user.id}` : Prisma.empty} ${q.sl ? Prisma.sql`AND t.sl = ${q.sl}` : Prisma.empty}
          ORDER BY t.last_activity ASC NULLS FIRST, t.id LIMIT 300`;
      return { cards, groups: [...groups, ...options.rows], callback };
  })();

  const G = (k: string) => out.groups.filter((g) => g.k === k);
  const userIds = [
    ...G("emp").map((g) => g.a!), ...G("chg").flatMap((g) => [g.a!, g.b!]), ...G("act").map((g) => g.a!),
    ...G("asales").map((g) => g.a!),
  ].filter(Boolean);
  const nm = await names(userIds);
  const who2 = (id: string | null) => (id ? (nm.get(id) ?? "—") : "");

  // Call Status Change History: person × dev rows, cells = distinct SPOCs moved to that status
  const sbDev = new Map(G("sbdev").map((g) => [`${g.a}|${g.b}`, n(g.n)]));
  const chgMap = new Map<string, { by: string; byId: string; dev: string; devName: string; total: number; st: Record<string, number> }>();
  for (const g of G("chg")) {
    const k = `${g.a}|${g.b}`;
    const r = chgMap.get(k) ?? { by: who2(g.a), byId: g.a!, dev: g.b ?? "", devName: who2(g.b), total: sbDev.get(k) ?? 0, st: {} };
    r.st[g.c!] = n(g.n);
    chgMap.set(k, r);
  }
  const chgRows = [...chgMap.values()].sort(
    (a, b) => a.by.localeCompare(b.by) || (a.dev ? 0 : 1) - (b.dev ? 0 : 1) || a.devName.localeCompare(b.devName),
  );
  const people = new Set(chgRows.map((r) => r.byId));
  const spocsTotal = G("sbdev").filter((g) => people.has(g.a!)).reduce((a, g) => a + n(g.n), 0);
  const act = new Map<string, number>();
  for (const g of G("act")) act.set(g.a!, (act.get(g.a!) ?? 0) + n(g.n));
  const mailSpocs = new Map(G("mailspocs").map((g) => [g.a!, n(g.n)]));
  const emp = new Map<string, Record<string, number>>();
  for (const g of G("emp")) emp.set(g.a!, { ...(emp.get(g.a!) ?? {}), [g.b || "__none"]: n(g.n) });
  const opt = (k: string) => G(k).map((g) => ({ id: g.a!, label: g.b ?? "" })).sort((a, b) => a.label.localeCompare(b.label));

  return {
    wide,
    isAdmin: req.user.isSuperAdmin,
    cards: Object.fromEntries(Object.entries(out.cards).map(([k, v]) => [k, n(v)])),
    lines: G("line").map((g) => ({ sl: g.a ?? "—", n: n(g.n) })),
    months: G("month").map((g) => ({ m: g.a!, n: n(g.n) })).sort((a, b) => a.m.localeCompare(b.m)),
    callStatus: G("cs").map((g) => ({ cs: g.a ?? "", n: n(g.n) })).sort((a, b) => b.n - a.n),
    people: [...act].map(([id, c]) => ({ name: who2(id), n: c })).sort((a, b) => b.n - a.n).slice(0, 15),
    changes: {
      n: G("act").filter((g) => g.b === "k").reduce((a, g) => a + n(g.n), 0),
      rows: chgRows,
      total: Object.fromEntries(G("chgtot").map((g) => [g.c!, n(g.n)])),
      spocsTotal,
    },
    mails: {
      n: G("act").filter((g) => g.b === "e").reduce((a, g) => a + n(g.n), 0),
      rows: G("act").filter((g) => g.b === "e")
        .map((g) => ({ name: who2(g.a), n: n(g.n), spocs: mailSpocs.get(g.a!) ?? 0, last: g.at }))
        .sort((a, b) => b.n - a.n),
    },
    emp: [...emp].map(([id, cs]) => ({ id, name: who2(id), cs })).sort((a, b) => a.name.localeCompare(b.name)),
    callback: {
      counts: Object.fromEntries(G("cb").map((g) => [g.a!, n(g.n)])),
      rows: out.callback.map((r) => clean(req, r)),
    },
    options: {
      addedBy: opt("by"),
      assignedSales: G("asales").map((g) => ({ id: g.a!, label: who2(g.a) })).sort((a, b) => a.label.localeCompare(b.label)),
      salesStatus: opt("ss"),
      role: opt("role"),
      clientCategory: opt("ccat"),
      designation: G("desig").map((g) => g.a!).sort((a, b) => a.localeCompare(b)),
      state: G("state").map((g) => g.a!).sort((a, b) => a.localeCompare(b)),
    },
    total: n(out.cards.total),
  };
}

// ── GET /spoc-activity
export const spocActivityDashboard = async (req: Request, res: Response) => {
  const { sort, dir, page: asked, ...filters } = req.validatedQuery as Q;
  const q = req.validatedQuery as Q;
  const key = `${req.user.id}|${JSON.stringify(filters)}`;
  if (req.query.nocache) {
    for (const m of [FIGURES, ROWS, CLIENTS] as Map<string, unknown>[]) for (const k of m.keys()) if (k.startsWith(`${req.user.id}|`)) m.delete(k);
    OPTIONS.delete(req.user.id);
  }
  const young = <T extends { at: number }>(x: T | undefined) => (x && Date.now() - x.at < TTL ? x : undefined);
  let fig = young(FIGURES.get(key));
  const cached = !!fig;
  const pagesOf = (total: number) => Math.max(1, Math.ceil(total / PAGE));
  const blockKey = (page: number) => `${key}|${sort}|${dir}|${Math.floor(((page - 1) * PAGE) / BLOCK)}`;
  const pageFor = (total: number) => Math.min(asked, pagesOf(total));
  let block = fig && young(ROWS.get(blockKey(pageFor(fig.data.total))));
  let clients = fig && young(CLIENTS.get(clientsKey(req, q)));

  if (!fig || !block || !clients) {
    const { ids, wide } = await who(req);
    const needRows = !block;
    [clients] = await Promise.all([
      clients ?? clientCounts(req, q, ids),
      !fig || needRows
        ? prisma.$transaction(
            async (tx) => {
              await buildBase(tx, req, ids);
              if (!fig) {
                fig = { at: Date.now(), data: await figures(tx, req, q, ids, wide) };
                keep(FIGURES, key, fig, 300);
              }
              const page = pageFor(fig.data.total);
              const from = Math.floor(((page - 1) * PAGE) / BLOCK) * BLOCK;
              const rows = await tx.$queryRaw<Row[]>`
                SELECT t.* FROM sad_t t WHERE ${filtersSql(req, q, ids)}
                ORDER BY ${SORTS[sort]} ${Prisma.raw(dir === "asc" ? "ASC NULLS FIRST" : "DESC NULLS LAST")}, t.id DESC LIMIT ${BLOCK} OFFSET ${from}`;
              block = { at: Date.now(), rows: rows.map((r) => clean(req, r)) };
              keep(ROWS, blockKey(page), block, 200);
            },
            { timeout: 120_000, maxWait: 20_000 },
          )
        : null,
    ]);
  }
  const { total } = fig!.data;
  const page = pageFor(total);
  const at = ((page - 1) * PAGE) % BLOCK;
  res.json({
    success: true,
    data: {
      ...fig!.data,
      clients: { total: clients!.total, withSpocs: clients!.withSpocs },
      rows: block!.rows.slice(at, at + PAGE),
      page,
      pages: pagesOf(total),
      pageSize: PAGE,
      cachedAt: cached ? new Date(fig!.at) : null,
    },
  });
};

/** the "Total clients" card: only the category and the service line move it (CASPA $clients_assigned / $clients_with) */
const CLIENTS = new Map<string, { at: number; total: number; withSpocs: number }>();
const clientsKey = (req: Request, q: Q) => `${req.user.id}|${q.ccat ?? ""}|${q.sl ?? ""}`;
async function clientCounts(req: Request, q: Q, ids: string[] | null) {
  const [r] = await prisma.$queryRaw<{ total: number; w: number }[]>`
    SELECT count(*)::int total, (count(*) FILTER (WHERE ${withSpocSql(req, q, ids)}))::int w
    FROM "Client" c LEFT JOIN "ClientRegistration" co ON co."clientId" = c.id WHERE ${clientsSql(req, q, ids)}`;
  const v = { at: Date.now(), total: r?.total ?? 0, withSpocs: r?.w ?? 0 };
  keep(CLIENTS, clientsKey(req, q), v, 300);
  return v;
}

// ── GET /spoc-activity/clients — CASPA ?clients=1, searched and paged here (the book is past 90,000 clients)
export const spocActivityClientsQuery = spocActivityQuery.pick({ ccat: true, sl: true, q: true }).extend({
  mode: z.enum(["all", "with", "without"]).default("all"),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
export const spocActivityClients = async (req: Request, res: Response) => {
  const v = req.validatedQuery as z.infer<typeof spocActivityClientsQuery>;
  const q = v as unknown as Q;
  const { ids } = await who(req);
  const like = `%${v.q ?? ""}%`;
  const has = withSpocSql(req, q, ids);
  const where = Prisma.sql`${clientsSql(req, q, ids)}
    ${v.mode === "with" ? Prisma.sql`AND ${has}` : v.mode === "without" ? Prisma.sql`AND NOT ${has}` : Prisma.empty}
    ${v.q
      ? Prisma.sql`AND (c.name ILIKE ${like} OR cat.label ILIKE ${like} OR ind.label ILIKE ${like}
          OR EXISTS (SELECT 1 FROM "ClientSpoc" s JOIN "User" h ON h.id = s."handlerId"
            WHERE s."clientId" = c.id AND ${spocSql(req, ids, q.sl)} AND concat_ws(' ', h."firstName", h."lastName") ILIKE ${like}))`
      : Prisma.empty}`;
  const from = Prisma.sql`"Client" c LEFT JOIN "ClientRegistration" co ON co."clientId" = c.id
    LEFT JOIN "Lookup" cat ON cat.id = co."categoryId" LEFT JOIN "Lookup" ind ON ind.id = co."industryId"`;
  const [items, [count]] = await Promise.all([
    prisma.$queryRaw<Row[]>`
      WITH cl AS (
        SELECT c.id, c.name, coalesce(cat.label, '') cat, coalesce(ind.label, '') ind FROM ${from} WHERE ${where}
        ORDER BY c.name, c.id LIMIT ${v.limit} OFFSET ${(v.page - 1) * v.limit})
      SELECT cl.*, coalesce(y.spocs, 0)::int spocs, y.sales
      FROM cl LEFT JOIN LATERAL (
        SELECT sum(x.n) spocs, string_agg(x.by || CASE WHEN x.k > 1 THEN ' (' || x.n || ')' ELSE '' END, ', ' ORDER BY x.by) sales
        FROM (
          SELECT concat_ws(' ', h."firstName", nullif(h."lastName", '')) AS by, count(*) n, count(*) OVER () k
          FROM "ClientSpoc" s JOIN "User" h ON h.id = s."handlerId"
          WHERE s."clientId" = cl.id AND ${spocSql(req, ids, q.sl)} GROUP BY h.id, h."firstName", h."lastName") x
      ) y ON true
      ORDER BY cl.name, cl.id`,
    prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int n FROM ${from} WHERE ${where}`,
  ]);
  res.json({ success: true, data: { items, total: count?.n ?? 0 } });
};

const CS_LABEL: Record<string, string> = {
  NO_ANSWER: "No Answer", BUSY: "Busy", SWITCHED_OFF: "Switched Off", WRONG_NUMBER: "Wrong Number",
  NUMBER_NOT_AVAILABLE: "Number Not Available", CONNECTED_NOT_RELEVANT: "Connected - Not Relevant",
  CONNECTED_ASK_TO_CALL_LATER: "Connected - Ask to Call Later", CONNECTED_INTERESTED: "Connected - Interested",
  CONNECTED_MEETING_REQUESTED: "Connected - Meeting Requested", MEETING_FIXED: "Meeting Fixed",
  EMAIL_PROPOSAL_REQUESTED: "Email/Proposal Requested", FOLLOW_UP_REQUIRED: "Follow-up Required",
  NOT_INTERESTED: "Not Interested", REFERRED_TO_ANOTHER_SPOC: "Referred to Another SPOC",
  DATA_CORRECTION_REQUIRED: "Data Correction Required", YES_OLD: "Yes (old)", NO_OLD: "No (old)",
};
const csv = (v: unknown) => {
  const s = v == null ? "" : v instanceof Date ? v.toISOString() : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// ── GET /spoc-activity/export — CASPA export=csv (admins only)
export const spocActivityExport = async (req: Request, res: Response) => {
  if (!req.user.isSuperAdmin) throw ApiError(403, "Export is for admins only", "ADMINS_ONLY");
  const q = req.validatedQuery as Q;
  const { ids } = await who(req);
  const rows = await prisma.$transaction(
    async (tx) => {
      await buildBase(tx, req, ids);
      const W = filtersSql(req, q, ids);
      const dir = Prisma.raw(q.dir === "asc" ? "ASC NULLS FIRST" : "DESC NULLS LAST");
      return tx.$queryRaw<Record<string, unknown>[]>`SELECT t.* FROM sad_t t WHERE ${W} ORDER BY ${SORTS[q.sort]} ${dir}, t.id DESC`;
    },
    { timeout: 120_000, maxWait: 20_000 },
  );
  const as = await names(rows.flatMap((r) => r.sales_ids as string[]));
  const head = ["SPOC ID", "SPOC", "Designation", "Client", "Client Category", "CSR Spent (latest FY)", "Industry", "Service Line",
    "Mobile", "Email", "SPOC Location", "Approx Distance (km)", "State", "Role", "SPOC Status", "Call Status", "Call Status Changes",
    "Comments", "Tasks Open", "Tasks In Progress", "Tasks Closed", "Emails", "Meetings", "Last Activity", "Added By", "Dev Team", "Assigned Sales"];
  const lines = [head.join(","), ...rows.map((r) => [
    r.id, r.name, r.designation, r.client_name, r.ccat, r.csr_spent, r.industry, r.sl, r.phone, r.email, r.loc, r.dist, r.state, r.role,
    r.ss, CS_LABEL[String(r.cs)] ?? "", r.n_calls, r.n_com, r.t_open, r.t_inprog, r.t_closed, r.n_mail, r.n_meet, r.last_activity,
    r.added_by, r.dev_names, (r.sales_ids as string[]).map((i) => as.get(i) ?? "").join(", "),
  ].map(csv).join(","))];
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="spoc_activity_${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send("\uFEFF" + lines.join("\n"));
};
