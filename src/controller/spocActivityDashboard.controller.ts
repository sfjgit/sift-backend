// File: spocActivityDashboard.controller.ts
// Path: src/controller/spocActivityDashboard.controller.ts
//
// CASPA 📋 SPOC Activity dashboard (spoc_activity_dashboard.php): calls, comments, tasks, mails and meetings
// logged against the SPOCs you can see, across people and service lines.
//   GET /spoc-activity          cards, service-line tabs, charts, the people tables, call-back list, filter
//                               options and one page of SPOC rows — all under the same filters
//   GET /spoc-activity/clients  the clients behind "Total clients" (in scope; with / without SPOCs)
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
// Per request the figures are built once into a temp table; every block below reads it.

import { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { associateSpocSql, resolveScopeUserIds } from "@/services/scope.service";
import { ApiError } from "@/utils/httpError";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PAGE = 50;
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
      CASE sl.code WHEN 'KAAS' THEN 'KaaS' WHEN 'TAAS' THEN 'TaaS' ELSE coalesce(sl.code, sl.name) END sl,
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
  await tx.$executeRaw`CREATE INDEX ON sad_t (id)`;
  await tx.$executeRaw`ANALYZE sad_t`;
}

const ACT = Prisma.sql`(t.n_com + t.n_task + t.n_mail + t.n_meet + t.n_calls > 0 OR t.cs <> '')`;
const HAS_SQL: Record<(typeof HAS)[number], Prisma.Sql> = {
  comments: Prisma.sql`t.n_com > 0`, topen: Prisma.sql`t.t_open > 0`, tinprog: Prisma.sql`t.t_inprog > 0`,
  tclosed: Prisma.sql`t.t_closed > 0`, emails: Prisma.sql`t.n_mail > 0`, meetings: Prisma.sql`t.n_meet > 0`,
  calls: Prisma.sql`t.n_calls > 0`, csset: Prisma.sql`t.cs <> ''`,
};

/** CASPA $w_all (+ sl unless skipSl). Returns a WHERE body over alias t. */
async function filtersSql(tx: Tx, q: Q, ids: string[] | null, skipSl = false): Promise<Prisma.Sql> {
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
    w.push(Prisma.sql`(t.name ILIKE ${like} OR t.client_name ILIKE ${like} OR t.email ILIKE ${like} OR t.phone ILIKE ${like})`);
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
  void tx;
  return Prisma.join(w, " AND ");
}

const names = async (ids: string[]) => {
  const us = ids.length
    ? await prisma.user.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, firstName: true, lastName: true } })
    : [];
  return new Map(us.map((u) => [u.id, `${u.firstName} ${u.lastName ?? ""}`.trim()]));
};

// CASPA caches the heavy figures per user + filters for 15 minutes ("↻ Refresh now" = nocache=1)
const CACHE = new Map<string, { at: number; data: unknown }>();
const TTL = 15 * 60_000;
const DEVS = Prisma.sql`unnest(CASE WHEN cardinality(t.dev_ids) = 0 THEN ARRAY['']::text[] ELSE t.dev_ids END)`;

// ── GET /spoc-activity
export const spocActivityDashboard = async (req: Request, res: Response) => {
  const q = req.validatedQuery as Q;
  const key = `${req.user.id}|${JSON.stringify({ ...q, nocache: undefined })}`;
  const hit = CACHE.get(key);
  if (hit && !req.query.nocache && Date.now() - hit.at < TTL) {
    res.json({ success: true, data: { ...(hit.data as object), cachedAt: new Date(hit.at) } });
    return;
  }
  const { ids, wide } = await who(req);
  const mine = (col: string) => (ids ? Prisma.sql`AND ${Prisma.raw(col)} = ANY(${ids})` : Prisma.empty);
  const inRange = (col: string) =>
    Prisma.sql`${q.from ? Prisma.sql`AND ${istDate(col)} >= ${q.from}::date` : Prisma.empty} ${q.to ? Prisma.sql`AND ${istDate(col)} <= ${q.to}::date` : Prisma.empty}`;
  const realChange = Prisma.sql`e."prevStatus" IS DISTINCT FROM e.status ${inRange('e."occurredAt"')} ${mine('e."calledById"')}`;

  const out = await prisma.$transaction(
    async (tx) => {
      await buildBase(tx, req, ids);
      const W = await filtersSql(tx, q, ids);
      const WALL = await filtersSql(tx, q, ids, true);
      await tx.$executeRaw`CREATE TEMP TABLE sad_f ON COMMIT DROP AS SELECT t.* FROM sad_t t WHERE ${W}`;
      const clientScope = ids
        ? Prisma.sql`AND (EXISTS (SELECT 1 FROM "ClientAssignment" a WHERE a."clientId" = c.id AND a."userId" = ANY(${ids}) AND a."endedAt" IS NULL)
                          OR c.id IN (SELECT client_id FROM sad_t))`
        : Prisma.empty;

      // cards + clients in one round trip
      const [cards = {}] = await tx.$queryRaw<Record<string, unknown>[]>`
        SELECT count(*) total, count(*) FILTER (WHERE ${ACT}) with_act, count(DISTINCT t.client_id) clients_spoc,
          sum(t.n_com) comments, sum(t.t_open) t_open, sum(t.t_inprog) t_inprog, sum(t.t_closed) t_closed,
          sum(t.n_mail) emails, sum(t.n_meet) meetings, sum(t.n_calls) calls,
          count(*) FILTER (WHERE t.cgroup <> 'none') cs_set,
          count(*) FILTER (WHERE t.cgroup = 'positive') cs_positive, count(*) FILTER (WHERE t.cgroup = 'followup') cs_followup,
          count(*) FILTER (WHERE t.cgroup = 'unreached') cs_unreached, count(*) FILTER (WHERE t.cgroup = 'negative') cs_negative,
          count(*) FILTER (WHERE t.cgroup = 'other') cs_other,
          (SELECT count(*) FROM "Client" c WHERE c."tenantId" = ${req.user.tenantId} AND c."deletedAt" IS NULL ${clientScope}) cl_total,
          (SELECT count(DISTINCT client_id) FROM sad_t) cl_with
        FROM sad_f t`;

      // every small grouped list in one round trip: k = which list
      const groups = await tx.$queryRaw<{ k: string; a: string | null; b: string | null; c: string | null; n: bigint; at: Date | null }[]>`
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
              WHERE x."spocId" IN (SELECT id FROM sad_f) ${inRange('x."createdAt"')} ${mine('x."authorId"')} GROUP BY 1, 2
            UNION ALL SELECT 't', x."createdById", count(*), max(x."createdAt") FROM "WorkTask" x
              WHERE x."spocId" IN (SELECT id FROM sad_f) AND x.kind <> 'MEETING' ${inRange('x."createdAt"')} ${mine('x."createdById"')} GROUP BY 1, 2
            UNION ALL SELECT 'e', x."actorId", count(*), max(x."createdAt") FROM "ClientActivity" x
              WHERE x."spocId" IN (SELECT id FROM sad_f) AND x.type = 'INTERACTION_LOGGED' AND x.meta->>'kind' = 'email_mark'
              AND x."actorId" IS NOT NULL ${inRange('x."createdAt"')} ${mine('x."actorId"')} GROUP BY 1, 2
            UNION ALL SELECT 'k', e."calledById", count(*), max(e."occurredAt") FROM "SpocCallEvent" e
              WHERE e."spocId" IN (SELECT id FROM sad_f) AND ${realChange} GROUP BY 1, 2
          ) x GROUP BY 2, 3
        UNION ALL SELECT 'mailspocs', x."actorId", NULL, NULL, count(DISTINCT x."spocId"), NULL FROM "ClientActivity" x
          WHERE x."spocId" IN (SELECT id FROM sad_f) AND x.type = 'INTERACTION_LOGGED' AND x.meta->>'kind' = 'email_mark'
          AND x."actorId" IS NOT NULL ${inRange('x."createdAt"')} ${mine('x."actorId"')} GROUP BY 2
        UNION ALL (SELECT 'desig', t.designation, NULL, NULL, count(*), NULL FROM sad_t t WHERE t.designation <> '' GROUP BY 2 ORDER BY 5 DESC LIMIT 2000)
        UNION ALL SELECT 'state', t.state, NULL, NULL, count(*), NULL FROM sad_t t WHERE t.state <> '' GROUP BY 2
        UNION ALL SELECT 'ss', t.ss_id, t.ss, NULL, count(*), NULL FROM sad_t t WHERE t.ss_id IS NOT NULL GROUP BY 2, 3
        UNION ALL SELECT 'role', t.role_id, t.role, NULL, count(*), NULL FROM sad_t t WHERE t.role_id IS NOT NULL GROUP BY 2, 3
        UNION ALL SELECT 'ccat', t.ccat_id, t.ccat, NULL, count(*), NULL FROM sad_t t WHERE t.ccat_id IS NOT NULL GROUP BY 2, 3
        UNION ALL SELECT 'by', t.handler_id, t.added_by, NULL, count(*), NULL FROM sad_t t GROUP BY 2, 3
        UNION ALL SELECT 'asales', a, NULL, NULL, count(*), NULL FROM sad_t t CROSS JOIN LATERAL unnest(t.sales_ids) a GROUP BY 2
        UNION ALL SELECT 'cb', t.cs, NULL, NULL, count(*), NULL FROM sad_t t WHERE t.cs = ANY(${CALLBACK})
          ${wide ? Prisma.sql`AND t.handler_id = ${req.user.id}` : Prisma.empty} ${q.sl ? Prisma.sql`AND t.sl = ${q.sl}` : Prisma.empty} GROUP BY 2`;

      // 🔔 call back (own SPOCs; wide viewers: the ones they added) + the page of rows, one round trip
      const total = n(cards.total);
      const pages = Math.max(1, Math.ceil(total / PAGE));
      const page = Math.min(q.page, pages);
      const dir = Prisma.raw(q.dir === "asc" ? "ASC NULLS FIRST" : "DESC NULLS LAST");
      const rowsAll = await tx.$queryRaw<Record<string, unknown>[]>`
        (SELECT 'cb' k, t.* FROM sad_t t WHERE t.cs = ANY(${CALLBACK})
          ${wide ? Prisma.sql`AND t.handler_id = ${req.user.id}` : Prisma.empty} ${q.sl ? Prisma.sql`AND t.sl = ${q.sl}` : Prisma.empty}
          ORDER BY t.last_activity ASC NULLS FIRST, t.id LIMIT 300)
        UNION ALL
        (SELECT 'row' k, t.* FROM sad_f t ORDER BY ${SORTS[q.sort]} ${dir}, t.id DESC LIMIT ${PAGE} OFFSET ${(page - 1) * PAGE})`;
      return { cards, groups, rowsAll, total, page, pages };
    },
    { timeout: 120_000, maxWait: 20_000 },
  );

  const G = (k: string) => out.groups.filter((g) => g.k === k);
  const strip = ({ k: _k, dev_ids: _d, sales_ids: _s, ...r }: Record<string, unknown>) => r;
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

  const data = {
    wide,
    isAdmin: req.user.isSuperAdmin,
    cards: Object.fromEntries(Object.entries(out.cards).filter(([k]) => !k.startsWith("cl_")).map(([k, v]) => [k, n(v)])),
    clients: { total: n(out.cards.cl_total), withSpocs: n(out.cards.cl_with) },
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
      rows: out.rowsAll.filter((r) => r.k === "cb").map(strip),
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
    rows: out.rowsAll.filter((r) => r.k === "row").map(strip),
    total: out.total,
    page: out.page,
    pages: out.pages,
    pageSize: PAGE,
  };
  if (CACHE.size > 300) CACHE.clear();
  CACHE.set(key, { at: Date.now(), data });
  res.json({ success: true, data: { ...data, cachedAt: null } });
};

// ── GET /spoc-activity/clients — CASPA ?clients=1
export const spocActivityClients = async (req: Request, res: Response) => {
  const q = req.validatedQuery as Q;
  const { ids } = await who(req);
  const rows = await prisma.$transaction(
    async (tx) => {
      await buildBase(tx, req, ids);
      const clientScope = ids
        ? Prisma.sql`AND (EXISTS (SELECT 1 FROM "ClientAssignment" a WHERE a."clientId" = c.id AND a."userId" = ANY(${ids}) AND a."endedAt" IS NULL)
                          OR c.id IN (SELECT client_id FROM sad_t))`
        : Prisma.empty;
      const ccat = q.ccat
        ? q.ccat === "__none" ? Prisma.sql`AND co."categoryId" IS NULL` : Prisma.sql`AND co."categoryId" = ${q.ccat}`
        : Prisma.empty;
      return tx.$queryRaw<Record<string, unknown>[]>`
        WITH x AS (SELECT client_id, added_by, count(*) n, count(*) OVER (PARTITION BY client_id) k FROM sad_t GROUP BY 1, 2),
        y AS (
          SELECT client_id, sum(n)::int spocs,
            string_agg(added_by || CASE WHEN k > 1 THEN ' (' || n || ')' ELSE '' END, ', ' ORDER BY added_by) sales
          FROM x GROUP BY 1)
        SELECT c.id, c.name, coalesce(cat.label, '') cat, coalesce(ind.label, '') ind, coalesce(y.spocs, 0) spocs, y.sales
        FROM "Client" c LEFT JOIN y ON y.client_id = c.id LEFT JOIN "ClientRegistration" co ON co."clientId" = c.id
        LEFT JOIN "Lookup" cat ON cat.id = co."categoryId" LEFT JOIN "Lookup" ind ON ind.id = co."industryId"
        WHERE c."tenantId" = ${req.user.tenantId} AND c."deletedAt" IS NULL ${clientScope} ${ccat}
        ORDER BY c.name LIMIT 5000`;
    },
    { timeout: 120_000, maxWait: 20_000 },
  );
  res.json({ success: true, data: { items: rows, capped: rows.length >= 5000 } });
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
      const W = await filtersSql(tx, q, ids);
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
