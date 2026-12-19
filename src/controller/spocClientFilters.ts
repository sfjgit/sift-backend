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
