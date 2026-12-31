// File: spocFacet.controller.ts
// Path: src/controller/spocFacet.controller.ts
//
// GET /spocs/facet?key=<filter>&<every other workspace filter>
//
// CASPA's filter_options (L11685): the values one dropdown can offer, with SPOC counts, under all
// the OTHER filters already set. The dropdown's own filter is left out, so ticking a second state
// never hides the first. The panel asks when a dropdown opens, not up front.

import { Request, Response } from "express";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { swr } from "@/utils/swrCache";
import { spocListWhere } from "@/controller/spoc.controller";
import { DES_PRIORITY_TOKEN, TOKEN_COLS, desigLineFor, priorityDesignationWhere, tokens } from "@/controller/spocClientFilters";
import { DISTANCE_BUCKETS, listSpocsQuery, type ListSpocsQuery } from "@/validators/client.validators";

/** fields on the SPOC row itself: one GROUP BY */
const SPOC_FIELDS = [
  "state", "district", "city", "pincode", "seniority",
  "salesStatusId", "sourceId", "roleCategoryId", "decisionAuthorityId", "orgTypeId", "revenueBandId", "handlerId",
] as const;
/** fields on the SPOC's client: counted per client, then summed */
const CLIENT_FIELDS = {
  cState: ["loc", "state"],
  cDistrict: ["loc", "district"],
  cPincode: ["loc", "pincode"],
  cCountry: ["loc", "country"],
  region: ["csr", "region"],
  internshipType: ["csr", "internshipType"],
  technologyType: ["csr", "technologyType"],
  sector: ["csr", "sector"],
  subSector: ["csr", "subSector"],
  implementingState: ["csr", "implementingState"],
  csrFy: ["csr", "latestFy"],
  csrCategory: ["csr", "caspaCsrCategory"],
  subCategory: ["co", "subCategory"],
  yrIn: ["co", "yearOfIncorporation"],
  industryId: ["co", "industryId"],
  clientCategoryId: ["co", "categoryId"],
  employeeSizeId: ["co", "employeeSizeId"],
} as const;
type ClientKey = keyof typeof CLIENT_FIELDS;
const isSpocField = (k: string): k is (typeof SPOC_FIELDS)[number] => (SPOC_FIELDS as readonly string[]).includes(k);
const isClientField = (k: string): k is ClientKey => k in CLIENT_FIELDS;

export const facetQuery = listSpocsQuery.extend({
  key: z
    .string()
    .trim()
    .refine((k) => isSpocField(k) || isClientField(k) || k === "distance" || k === "desig" || k === "assignedTo" || /^tech:[A-Z_]+$/.test(k), "Unknown filter"),
});

const LIMIT = 300;
/** the select keys are dynamic, so Prisma cannot type the rows; read them back by name */
const pick = (t: Record<string, unknown>[], col: string) => t.map((r) => ({ clientId: String(r.clientId), v: r[col] }));
// up to this many clients are asked for by id; more, and the whole column is read in one go and matched
// here (19 trips of 5,000 ids each took ~30 s for all 92k clients)
const BY_ID = 5000;

const someClients = (n: Map<string, number>) => (n.size > BY_ID ? {} : { clientId: { in: [...n.keys()] } });

/** [value, spocCount] sorted commonest first */
const ranked = (m: Map<string, number>, limit = LIMIT) =>
  [...m.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([value, count]) => ({ value, label: value, count }));

// Cached a short while (utils/swrCache): an open-ended list such as "client country" over every
// SPOC is a ~10 s count. Keyed per user, since "my key accounts" and the like depend on who asks.
// The builder answers with res.json in three places, so it is handed a stand-in that keeps the data.
export const spocFacet = async (req: Request, res: Response) => {
  const key = `facet:${req.user.tenantId}:${req.user.id}:${JSON.stringify(req.validatedQuery)}`;
  const { value } = await swr(key, async () => {
    let data: unknown;
    const keep = { json: (body: { data: unknown }) => ((data = body.data), keep) } as unknown as Response;
    await buildFacet(req, keep);
    return data;
  });
  res.json({ success: true, data: value });
};

const buildFacet = async (req: Request, res: Response) => {
  const { key, ...rest } = req.validatedQuery as ListSpocsQuery & { key: string };
  const q = { ...rest } as ListSpocsQuery & Record<string, unknown>;

  // leave this dropdown's own filter out
  const techCode = key.startsWith("tech:") ? key.slice(5) : null;
  if (techCode) q.tech = (q.tech ?? []).filter((t) => !t.startsWith(`${techCode}:`));
  else delete q[key];
  const where = await spocListWhere(req, q);

  const counts = new Map<string, number>();
  // csv parts and technographics match case-insensitively, so "CSR-New" and "CSR-NEW" are one
  // choice (its commonest spelling names it); exact-match fields keep their spellings apart
  const fold = techCode !== null || key in TOKEN_COLS || key === "desig";
  const spelt = new Map<string, Map<string, number>>(); // folded → each spelling's SPOCs
  const add = (v: unknown, n: number) => {
    if (v === null || v === undefined) return;
    let s = String(v).replace(/\s+/g, " ").trim();
    if (!s) return;
    if (fold) {
      const k = s.toLowerCase();
      const by = spelt.get(k) ?? spelt.set(k, new Map()).get(k)!;
      by.set(s, (by.get(s) ?? 0) + n);
      s = k;
    }
    counts.set(s, (counts.get(s) ?? 0) + n);
  };
  const byName = () =>
    fold ? new Map([...counts].map(([k, n]) => [ranked(spelt.get(k)!, 1)[0]!.value, n] as const)) : counts;

  if (key === "desig") {
    // every designation in use (people search this list, so it is long), the ★ priority
    // choice on top with the SPOCs it covers — CASPA's desPrioDecorate
    const [rows, prio] = await Promise.all([
      prisma.clientSpoc.groupBy({ by: ["designation"], where, _count: { _all: true } }),
      desigLineFor(q.serviceLineId).then(priorityDesignationWhere).then((p) => prisma.clientSpoc.count({ where: { AND: [where, p] } })),
    ]);
    for (const r of rows) add(r.designation, r._count._all);
    const data = [
      { value: DES_PRIORITY_TOKEN, label: "★ Priority designations (P1–P4)", count: prio },
      ...ranked(byName(), 3000),
    ];
    return res.json({ success: true, data });
  } else if (isSpocField(key)) {
    const rows = await prisma.clientSpoc.groupBy({ by: [key], where, _count: { _all: true } });
    for (const r of rows) add((r as Record<string, unknown>)[key], r._count._all);
  } else if (key === "assignedTo") {
    // CASPA's "All Assigned CSR": the client's current Assigned Sales; a client's SPOCs count for each of them
    const perClient = await prisma.clientSpoc.groupBy({ by: ["clientId"], where, _count: { _all: true } });
    const n = new Map(perClient.map((r) => [r.clientId, r._count._all]));
    const rows = await prisma.clientAssignment.findMany({
      where: { endedAt: null, role: "SALES", ...someClients(n) },
      select: { clientId: true, userId: true },
    });
    const seen = new Set<string>(); // one person can hold two open SALES rows on a client
    for (const r of rows) {
      const pair = `${r.clientId}:${r.userId}`;
      const c = n.get(r.clientId);
      if (!c || seen.has(pair)) continue;
      seen.add(pair);
      add(r.userId, c);
    }
  } else if (key === "distance") {
    const rows = await prisma.clientSpoc.groupBy({ by: ["distanceKm"], where: { AND: [where, { distanceKm: { not: null } }] }, _count: { _all: true } });
    for (const r of rows) {
      const d = Number(r.distanceKm);
      const b = DISTANCE_BUCKETS.find((x) => d >= x.lo && (x.hi === null || d < x.hi));
      if (b) add(b.key, r._count._all);
    }
    // CASPA's bucket order, not commonest-first: it is a scale
    const data = DISTANCE_BUCKETS.map((b) => ({ value: b.key, label: b.label, count: counts.get(b.key) ?? 0 }));
    return res.json({ success: true, data });
  } else {
    // per client, then summed: a client attribute counts every SPOC of that client
    const perClient = await prisma.clientSpoc.groupBy({ by: ["clientId"], where, _count: { _all: true } });
    const n = new Map(perClient.map((r) => [r.clientId, r._count._all]));
    const among = someClients(n);
    let rows: { clientId: string; v: unknown }[] = [];
    if (techCode) {
      const t = await prisma.clientTechnology.findMany({
        where: { ...among, category: { code: techCode } },
        select: { clientId: true, details: true },
      });
      rows = t.map((r) => ({ clientId: r.clientId, v: r.details }));
    } else if (isClientField(key)) {
      const [src, col] = CLIENT_FIELDS[key];
      const has = { ...among, [col]: { not: null } };
      const select = { clientId: true, [col]: true };
      const t =
        src === "loc"
          ? await prisma.clientLocation.findMany({ where: { ...has, isPrimary: true }, select })
          : src === "csr"
            ? await prisma.clientCsr.findMany({ where: has, select })
            : await prisma.clientCompany.findMany({ where: has, select });
      rows = pick(t as unknown as Record<string, unknown>[], col);
      // a government client's department category counts as its sub category (as in tokenClientIds)
      if (key === "subCategory") {
        const g = await prisma.clientGovt.findMany({ where: { ...among, departmentCategory: { not: null } }, select: { clientId: true, departmentCategory: true } });
        const both = new Map(rows.map((r) => [r.clientId, String(r.v)]));
        for (const x of g) both.set(x.clientId, [both.get(x.clientId), x.departmentCategory].filter(Boolean).join(","));
        rows = [...both].map(([clientId, v]) => ({ clientId, v }));
      }
    }
    for (const r of rows) {
      const c = n.get(r.clientId);
      if (!c) continue; // a client outside the view
      if (fold) for (const part of new Set(tokens(String(r.v ?? "")))) add(part, c);
      else add(r.v, c);
    }
  }

  // technographic entries carry CASPA's junk ("Not Found") — those are not choices
  if (techCode) for (const k of [...counts.keys()]) if (/^(not found|na|n\/a|none|nil|-)$/i.test(k)) counts.delete(k);
  if (key === "handlerId" || key === "assignedTo") {
    // people: the name goes with the count, since not every role may read the user list
    const data = ranked(counts);
    const users = await prisma.user.findMany({
      where: { tenantId: req.user.tenantId, id: { in: data.map((d) => d.value) } },
      select: { id: true, firstName: true, lastName: true },
    });
    const names = new Map(users.map((u) => [u.id, [u.firstName, u.lastName].filter(Boolean).join(" ")]));
    return res.json({ success: true, data: data.map((d) => ({ ...d, label: names.get(d.value) || "Former user" })) });
  }
  res.json({ success: true, data: ranked(byName()) });
};

