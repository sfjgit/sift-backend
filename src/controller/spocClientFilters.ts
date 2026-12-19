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
  return rows.map((r) => r.id);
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
 * CASPA's "Priority designations (P1–P4)" (view_spoc_csr_dashboard.php L441–487): a title counts
 * when it has a TOPIC word AND a LEVEL word ("Manager CSR" or "CSR Executive" alone do not).
 *   P1 Head / Director / General Manager - CSR, Sustainability, ESG, EHS
 *   P2 Lead / Senior or Chief Manager / DGM / AGM / Deputy Head / Programme Manager
 *   P3 Chief … Officer / Executive or Whole-time Director / CSR Committee
 *   P4 Vice President (Senior / Associate / Assistant / Deputy)
 * The patterns are CASPA's own, lower-case POSIX: Postgres `~` reads them as MySQL REGEXP did.
 * The page (FilterPanel.tsx) holds the same two patterns for its ★ marks.
 */
export const DES_PRIORITY_TOKEN = "__priority__";
const DES_PRIORITY_TOPIC_RE = "(^|[^a-z])(csr|esg|ehs)([^a-z]|$)|sustainab|social responsib";
const DES_PRIORITY_LEVEL_RE =
  "(^|[^a-z])(head|director|general manager|gm|dgm|agm|lead|senior manager|sr[.]? ?manager|chief|cso|program manager|programme manager|vice[ -]?president|vp|svp|avp|dvp|committee|chairman|chairperson)([^a-z]|$)";

/** the designations in use that are priority ones — the pattern is re-read each time, so a
 *  title added tomorrow is covered without a code change */
export const priorityDesignationWhere = async (): Promise<Prisma.ClientSpocWhereInput> => {
  const rows = await prisma.$queryRaw<{ d: string }[]>`
    SELECT DISTINCT designation AS d FROM "ClientSpoc"
    WHERE lower(designation) ~ ${DES_PRIORITY_TOPIC_RE} AND lower(designation) ~ ${DES_PRIORITY_LEVEL_RE}`;
  return { designation: { in: rows.map((r) => r.d) } };
};

export const designationWhere = async (picked: string[]): Promise<Prisma.ClientSpocWhereInput> => {
  const others = picked.filter((v) => v !== DES_PRIORITY_TOKEN);
  const or: Prisma.ClientSpocWhereInput[] = [];
  if (picked.includes(DES_PRIORITY_TOKEN)) or.push(await priorityDesignationWhere());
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
 * rule as the Coverage list (programmes.controller countPrograms).
 */
export const programClientIds = async (key: "skilling" | "placement"): Promise<string[]> => {
  const col = Prisma.raw(key === "skilling" ? `"skillingPrograms"` : `"placementPrograms"`);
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
  if (q.desig?.length) out.push(await designationWhere(q.desig));

  if (q.mailStage) out.push(mailStageWhere(q.mailStage));

  if (q.waSt || q.waM || q.waDf || q.waDt) {
    const some = { campaignRecipients: { some: waSendWhere(q) } };
    out.push(q.waSt === "notsent" ? { NOT: some } : some);
  }

  // CASPA's Programs (clients) chips — one state per programme, the last one picked wins
  const prog = new Map((q.prog ?? []).map((t) => t.split(":") as ["skilling" | "placement", "has" | "no"]));
  for (const [key, state] of prog) {
    const ids = await programClientIds(key);
    out.push(state === "has" ? { clientId: { in: ids } } : { NOT: { clientId: { in: ids } } });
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
