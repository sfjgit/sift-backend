// File: depTabs.controller.ts
// Path: src/controller/depTabs.controller.ts
//
// GET /spocs/dep-tabs — the dashboard's B2G tabs SPSU / CPSU / Skilling (CASPA b2ispoc_depSegTabs, 16 Dec 2026).
//   tabs    the ones this person gets: everyone who sees all SPOCs has all three, others those they have SPOCs in
//   counts  SPOCs behind each under the filters sent (the caller sends the B2G business unit), and `all` of them
// The tab itself is the "Sub category" filter: spocClientFilters reads a government client's department category there.

import type { Request, Response } from "express";
import prisma from "@/utils/prisma/client";
import { swr } from "@/utils/swrCache";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";
import type { ListSpocsQuery } from "@/validators/client.validators";

const TABS = ["SPSU", "CPSU", "Skilling"] as const; // CASPA's order

export const depTabs = async (req: Request, res: Response) => {
  const q = { ...(req.validatedQuery as ListSpocsQuery), segment: undefined, subCategory: undefined };
  const who = `${req.user.tenantId}:${req.user.id}`;
  const count = async (query: ListSpocsQuery) => {
    const base = await spocListWhere(req, query);
    const of = (d: string) => prisma.clientSpoc.count({ where: { AND: [base, { client: { govt: { departmentCategory: d } } }] } });
    const [all, ...n] = await Promise.all([prisma.clientSpoc.count({ where: base }), ...TABS.map(of)]);
    return { all: all!, ...(Object.fromEntries(TABS.map((t, i) => [t, n[i]!])) as Record<(typeof TABS)[number], number>) };
  };
  const [counts, own] = await Promise.all([
    swr(`dep-tabs:${who}:${JSON.stringify(q)}`, () => count(q)),
    req.scope === "ALL" ? null : swr(`dep-tabs:${who}:scope`, () => count(EMPTY_LIST_QUERY)),
  ]);
  res.json({ success: true, data: { tabs: TABS.filter((t) => !own || own.value[t] > 0), counts: counts.value } });
};
