// File: spocClientFilters.ts
// Path: src/controller/spocClientFilters.ts
//
// CASPA's client-side filter set (view_spoc_csr_dashboard.php L497–540): the client's address,
// its tbl_csr attributes, technographics, and the SPOC's distance. Kept apart from
// spoc.controller.ts so the facet endpoint can share the rules without an import loop.
//
// CASPA's three match kinds, as they land here:
//   in    exact value                → region, internship type, yr. incorporated, address
//   csv   any comma-separated part   → technology type, sub category (and, here, sector,
//                                      sub sector, implementing state: CASPA matches those whole,
//                                      but their values ARE lists, so a part is what people pick)
//   like  substring                  → the 11 technographics

import { DES_PRIORITY_RE, desigLine, type DesigLine } from "@/config/desigPriority";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { DISTANCE_BUCKETS, type ListSpocsQuery } from "@/validators/client.validators";

/** the csv-valued client columns, by query key → [table, column]. A fixed list: these go into SQL. */
export const TOKEN_COLS = {
  technologyType: ["ClientCsr", "technologyType"],
  sector: ["ClientCsr", "sector"],
  subSector: ["ClientCsr", "subSector"],
  implementingState: ["ClientCsr", "implementingState"],
  subCategory: ["ClientRegistration", "subCategory"], // ClientCompany's table
} as const;
export type TokenKey = keyof typeof TOKEN_COLS;

/** a csv cell's parts, trimmed, blanks dropped */
export const tokens = (cell: string | null | undefined): string[] =>
  (cell ?? "")
    .split(",")
    .map((t) => t.replace(/\s+/g, " ").trim())
    .filter(Boolean);

/** clients whose csv cell has one of these parts (case-insensitive) */
const tokenClientIds = async (key: TokenKey, values: string[]): Promise<string[]> => {
  const [table, col] = TOKEN_COLS[key];
  const vals = values.map((v) => v.replace(/\s+/g, " ").trim().toLowerCase());
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT "clientId" AS id FROM ${Prisma.raw(`"${table}"`)}
    WHERE EXISTS (
      SELECT 1 FROM unnest(string_to_array(${Prisma.raw(`"${col}"`)}, ',')) t
      WHERE lower(regexp_replace(btrim(t), '\\s+', ' ', 'g')) = ANY(${vals})
    )`;
  if (key !== "subCategory") return rows.map((r) => r.id);
  // a government client's sub category is its department category (CASPA dep_category: SPSU / CPSU / Skilling)
  const govt = await prisma.clientGovt.findMany({
    where: { departmentCategory: { in: vals, mode: "insensitive" } },
    select: { clientId: true },
  });
  return [...new Set([...rows.map((r) => r.id), ...govt.map((g) => g.clientId)])];
};

export const distanceWhere = (keys: string[]): Prisma.ClientSpocWhereInput => ({
  OR: DISTANCE_BUCKETS.filter((b) => keys.includes(b.key)).map((b) => ({
    distanceKm: { gte: b.lo, ...(b.hi !== null && { lt: b.hi }) },
  })),
});

/** "ERP:SAP" pairs → { ERP: ["SAP"] } */
export const techPairs = (tech: string[] | undefined): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  for (const t of tech ?? []) {
    const i = t.indexOf(":");
    const code = t.slice(0, i);
    (out[code] ??= []).push(t.slice(i + 1).trim());
  }
  return out;
};

/**
 * CASPA's "Priority designations" — per service line since SL12 (src/config/desigPriority.ts):
 *   CSR  (view_spoc_csr_dashboard.php L441–487): a TOPIC word (CSR / ESG / EHS / sustainability) AND a LEVEL word;
 *   KaaS (and OEM) / TaaS (view_spoc_kaas/taas_dashboard.php): a LEVEL word AND a FUNCTION word, or an ALWAYS
 *   title, and no EXCLUDE word.
 * Which line: the one service line the roster is filtered to; none or several → CSR (the combined page's rule).
 * The patterns are CASPA's own, lower-case POSIX: Postgres `~` reads them as MySQL REGEXP did.
 */
export const DES_PRIORITY_TOKEN = "__priority__";

const slCodes = new Map<string, string | null>();
/** the rules for a roster filtered to these service-line ids */
export const desigLineFor = async (serviceLineIds?: string[] | null): Promise<DesigLine> => {
  if (serviceLineIds?.length !== 1) return "CSR";
  const id = serviceLineIds[0]!;
  if (!slCodes.has(id)) {
    const sl = await prisma.serviceLine.findUnique({ where: { id }, select: { code: true, name: true } });
    slCodes.set(id, sl ? (sl.code ?? sl.name) : null);
  }
  return desigLine(slCodes.get(id));
};

/** the designations in use that are priority ones for this line.
 *
 *  Was one regex scan of every ClientSpoc row per request — 21 s for KaaS, 16 s for TaaS (294k rows,
 *  ~85k distinct titles, 26 Dec 2026). It held a pooled connection the whole time, so a dashboard
 *  load with the default "Priority designations" filter starved the pool (9) and everything else
 *  failed with "can't reach the server" — ticket #11. Now: read the distinct titles once (~0.5 s),
 *  match them here with the same patterns, and keep the answer for a few minutes (a title added
 *  since is covered on the next refresh). Concurrent callers share one load. */
const PRIO_TTL_MS = 10 * 60_000;
const prioCache = new Map<DesigLine, { at: number; titles: Promise<string[]> }>();
let distinctTitles: { at: number; rows: Promise<string[]> } | null = null;

const titlesInUse = () => {
  if (!distinctTitles || Date.now() - distinctTitles.at > PRIO_TTL_MS) {
    const rows = prisma.$queryRaw<{ d: string }[]>`
      SELECT DISTINCT designation AS d FROM "ClientSpoc" WHERE designation IS NOT NULL`.then((r) => r.map((x) => x.d));
    distinctTitles = { at: Date.now(), rows };
    rows.catch(() => (distinctTitles = null)); // a failed read is retried next time, not cached
  }
  return distinctTitles.rows;
};

/** the SQL rule this replaced, exactly: lower(designation) ~ pattern (POSIX ARE ≈ JS for these) */
const priorityTitles = (line: DesigLine, all: string[]) => {
  const r = DES_PRIORITY_RE[line];
  const topic = new RegExp(r.topic);
  const level = new RegExp(r.level);
  const always = r.always ? new RegExp(r.always) : null;
  const exclude = r.exclude ? new RegExp(r.exclude) : null;
  return all.filter((d) => {
    const t = d.toLowerCase();
    if (exclude?.test(t)) return false;
    return (topic.test(t) && level.test(t)) || !!always?.test(t);
  });
};

export const priorityDesignationWhere = async (line: DesigLine = "CSR"): Promise<Prisma.ClientSpocWhereInput> => {
  let hit = prioCache.get(line);
  if (!hit || Date.now() - hit.at > PRIO_TTL_MS) {
    const titles = titlesInUse().then((all) => priorityTitles(line, all));
    hit = { at: Date.now(), titles };
    prioCache.set(line, hit);
    titles.catch(() => prioCache.delete(line));
  }
  return { designation: { in: await hit.titles } };
};

export const designationWhere = async (picked: string[], line: DesigLine = "CSR"): Promise<Prisma.ClientSpocWhereInput> => {
  const others = picked.filter((v) => v !== DES_PRIORITY_TOKEN);
  const or: Prisma.ClientSpocWhereInput[] = [];
  if (picked.includes(DES_PRIORITY_TOKEN)) or.push(await priorityDesignationWhere(line));
  if (others.length) or.push({ designation: { in: others, mode: "insensitive" } });
  return { OR: or };
};

/**
 * CASPA's "worked" (b2ispoc_workedCond): a call status, a comment, a task or call history.
 * On our tables: callStatus, a note on the SPOC, a task, a logged call. Not "any activity" —
 * an import or a sales-status edit is not somebody working the SPOC.
 */
export const workedSpoc: Prisma.ClientSpocWhereInput = {
  OR: [{ callStatus: { not: null } }, { notesList: { some: {} } }, { tasks: { some: {} } }, { callEvents: { some: {} } }],
};
/** CASPA cworked: the client has at least one worked SPOC */
export const workedClient: Prisma.ClientWhereInput = { spocs: { some: { isActive: true, ...workedSpoc } } };

/**
 * Clients whose Skilling Programs / Placement Execution list has at least one entry with any
 * non-blank value — CASPA's b2ispoc_progHasExpr ('[]', '[{}]' and blanks are "no"), and the same
 * list the Programs window reads (programmes.controller).
 */
export type ProgramKey = "skilling" | "placement" | "training" | "tech" | "job";
/**
 * Clients that have something in this programme field. skilling / placement / training are the
 * JSON lists on ClientCsr (an entry counts when one of its values is filled); tech / job are the
 * KaaS / TaaS stack reports (a Tech Stack / Job Stack report document — CASPA
 * tbl_client_attachments.tech_attach / job_stack).
 */
export const programClientIds = async (key: ProgramKey): Promise<string[]> => {
  if (key === "tech" || key === "job") {
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT d."clientId" AS id FROM "ClientDocument" d JOIN "Lookup" l ON l.id = d."typeId"
       WHERE l.type = 'DOCUMENT_TYPE' AND l.code = ${key === "tech" ? "TECH_STACK" : "JOB_STACK"}`;
    return rows.map((r) => r.id);
  }
  const col = Prisma.raw(key === "skilling" ? `"skillingPrograms"` : key === "placement" ? `"placementPrograms"` : `"trainingPrograms"`);
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT "clientId" AS id FROM "ClientCsr"
    WHERE EXISTS (
      SELECT 1 FROM jsonb_array_elements(
        CASE jsonb_typeof(${col}) WHEN 'array' THEN ${col} WHEN 'object' THEN jsonb_build_array(${col}) ELSE '[]'::jsonb END
      ) x(e)
      WHERE jsonb_typeof(x.e) = 'object'
        AND EXISTS (SELECT 1 FROM jsonb_each_text(x.e) kv WHERE btrim(coalesce(kv.value, '')) <> '')
    )`;
  return rows.map((r) => r.id);
};

/**
 * CASPA's WhatsApp filter (b2ispoc_waFilterWhere): a WhatsApp send to this SPOC that is
 *   sent       not failed                       delivered  + a delivery, read or reply
 *   read       + read or replied                replied    + a reply
 *   failed     not delivered                    notsent    NO send matching the rest
 * narrowed to one message and a sent-between range. "Not sent" + a message = the SPOCs that never
 * got that message. (CASPA also matches other SPOC rows with the same mobile; ours are per SPOC.)
 */
export const waSendWhere = (q: Pick<ListSpocsQuery, "waSt" | "waM" | "waDf" | "waDt">): Prisma.CampaignRecipientWhereInput => {
  const ok: Prisma.CampaignRecipientWhereInput = { status: { not: "FAILED" } };
  const byStatus: Record<string, Prisma.CampaignRecipientWhereInput> = {
    failed: { status: "FAILED" },
    delivered: { ...ok, OR: [{ deliveredAt: { not: null } }, { openedAt: { not: null } }, { repliedAt: { not: null } }] },
    read: { ...ok, OR: [{ openedAt: { not: null } }, { repliedAt: { not: null } }] },
    replied: { repliedAt: { not: null } },
  };
  const m = q.waM;
  return {
    sentAt: {
      not: null,
      ...(q.waDf && { gte: new Date(`${q.waDf}T00:00:00+05:30`) }),
      ...(q.waDt && { lt: new Date(new Date(`${q.waDt}T00:00:00+05:30`).getTime() + 86_400_000) }),
    },
    campaign: {
      channel: "WHATSAPP",
      ...(m && (m.startsWith("c:") ? { id: m.slice(2) } : { waProgrammeId: m })),
    },
    ...(byStatus[q.waSt ?? ""] ?? ok),
  };
};

/**
 * CASPA's contact stages (b2ispoc_campaignStageCond with ?reach=1): a SPOC's highest email stage,
 * FRESH = First Contact (0) … FU5 (5). "Received stage k" = got k or later; "fresh" = never put in
 * an email campaign. Campaign screens only count SPOCs with a usable email (CASPA L2472).
 */
const STAGES = ["FRESH", "FU1", "FU2", "FU3", "FU4", "FU5"] as const;
export const mailableSpoc: Prisma.ClientSpocWhereInput = { email: { contains: "@" } };
export const neverMailed: Prisma.ClientSpocWhereInput = { NOT: { campaignRecipients: { some: { campaign: { channel: "EMAIL" } } } } };
export const mailStageWhere = (stage: string): Prisma.ClientSpocWhereInput => {
  if (stage === "fresh") return { AND: [mailableSpoc, neverMailed] };
  const k = Number(stage.slice(1));
  return {
    AND: [
      mailableSpoc,
      { campaignRecipients: { some: { campaign: { channel: "EMAIL" }, sentAt: { not: null }, stage: { in: [...STAGES.slice(k)] } } } },
    ],
  };
};

export const clientFilterWhere = async (q: ListSpocsQuery): Promise<Prisma.ClientSpocWhereInput[]> => {
  const out: Prisma.ClientSpocWhereInput[] = [];

  // the client's own address = its primary location (how the CASPA client import landed)
  const loc: Prisma.ClientLocationWhereInput = {};
  if (q.cState?.length) loc.state = { in: q.cState };
  if (q.cDistrict?.length) loc.district = { in: q.cDistrict };
  if (q.cPincode?.length) loc.pincode = { in: q.cPincode };
  if (q.cCountry?.length) loc.country = { in: q.cCountry };
  if (Object.keys(loc).length) out.push({ client: { locations: { some: { isPrimary: true, ...loc } } } });

  const csr: Prisma.ClientCsrWhereInput = {};
  if (q.region?.length) csr.region = { in: q.region };
  if (q.internshipType?.length) csr.internshipType = { in: q.internshipType };
  if (Object.keys(csr).length) out.push({ client: { csr } });

  if (q.yrIn?.length) out.push({ client: { company: { yearOfIncorporation: { in: q.yrIn.map(Number) } } } });

  for (const key of Object.keys(TOKEN_COLS) as TokenKey[]) {
    const v = q[key];
    if (v?.length) out.push({ clientId: { in: await tokenClientIds(key, v) } });
  }

  if (q.distance?.length) out.push(distanceWhere(q.distance));
  if (q.desig?.length) out.push(await designationWhere(q.desig, await desigLineFor(q.serviceLineId)));

  if (q.mailStage) out.push(mailStageWhere(q.mailStage));

  if (q.waSt || q.waM || q.waDf || q.waDt) {
    const some = { campaignRecipients: { some: waSendWhere(q) } };
    out.push(q.waSt === "notsent" ? { NOT: some } : some);
  }

  // CASPA's Programs (clients) chips — one state per programme, the last one picked wins
  const prog = new Map((q.prog ?? []).map((t) => t.split(":") as [ProgramKey, "has" | "no"]));
  for (const [key, state] of prog) {
    const ids = await programClientIds(key);
    out.push(state === "has" ? { clientId: { in: ids } } : { NOT: { clientId: { in: ids } } });
  }

  // SL10 — Create Campaign's stack checkbox (CASPA has_stacks): the client has a Tech Stack report
  // AND, on KaaS, Training Programs (kaas_hasStacksCond) / on TaaS, a Job Stack report (b2ispoc_hasStacksCond)
  if (q.stacks) {
    const [tech, other] = await Promise.all([programClientIds("tech"), programClientIds(q.stacks === "kaas" ? "training" : "job")]);
    const both = new Set(other);
    out.push({ clientId: { in: tech.filter((id) => both.has(id)) } });
  }

  for (const [code, vals] of Object.entries(techPairs(q.tech))) {
    out.push({
      client: {
        technologies: {
          some: {
            category: { code },
            OR: vals.map((v) => ({ details: { contains: v, mode: "insensitive" as const } })),
          },
        },
      },
    });
  }
  return out;
};
