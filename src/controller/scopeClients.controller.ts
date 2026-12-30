// File: scopeClients.controller.ts
// Path: src/controller/scopeClients.controller.ts
//
// The clients behind the dashboard's client cards (CASPA openNoSpocModal, api=no_spoc_clients):
//   all         "Total clients": every client in scope, with or without a SPOC
//   none        "No SPOC": in scope, no SPOC in this view
//   assigned    clients with a SPOC in this view that somebody is assigned to
//   unassigned  … and those nobody is assigned to
// Each list is read with the same conditions as its card (getCoverage), so it holds exactly that many
// clients under every dashboard filter. 100 at a time; the download reads them all.

import type { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { clientWhere, coverageQuery, spocSliceSql, spocWhere } from "@/controller/coverage.controller";
import { programLines } from "@/controller/programmes.controller";

const PAGE = 100;
const CHUNK = 5000;

export const scopeClientsQuery = coverageQuery.extend({
  list: z.enum(["all", "none", "assigned", "unassigned"]).default("all"),
  /** a client name or CASPA id typed on the list */
  find: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  export: z.enum(["1"]).optional(),
});

const SELECT = {
  id: true,
  name: true,
  legacyCaspaId: true,
  company: { select: { industry: { select: { label: true } }, category: { select: { label: true } } } },
  csr: { select: { latestSpentRs: true, latestFy: true } },
  locations: { where: { isActive: true }, orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }], take: 1, select: { state: true } },
} satisfies Prisma.ClientSelect;

export const scopeClients = async (req: Request, res: Response) => {
  const { list, find, page, export: download, ...slice } = req.validatedQuery as z.infer<typeof scopeClientsQuery>;
  if (download && !(req.user.isSuperAdmin || req.permissions?.["spocs.export"]))
    return res.status(403).json({ success: false, message: "You cannot download this list", code: "FORBIDDEN" });
  const caspaId = find && /^\d{1,9}$/.test(find) ? Number(find) : null;

  // how many, and the ids of rows [skip, skip + take) by name
  let count: () => Promise<number>;
  let ids: (skip: number, take: number) => Promise<string[]>;
  if (list === "assigned" || list === "unassigned") {
    const on = Prisma.sql`EXISTS (SELECT 1 FROM "ClientAssignment" a WHERE a."clientId" = c.id AND a."endedAt" IS NULL)`;
    const typed = find ? Prisma.sql`AND (c.name ILIKE ${`%${find.replace(/[\\%_]/g, "\\$&")}%`} ${caspaId ? Prisma.sql`OR c."legacyCaspaId" = ${caspaId}` : Prisma.empty})` : Prisma.empty;
    const where = Prisma.sql`${await spocSliceSql(req, slice)} AND ${list === "assigned" ? on : Prisma.sql`NOT ${on}`} ${typed}`;
    count = () =>
      prisma.$queryRaw<{ n: number }[]>`SELECT COUNT(DISTINCT c.id)::int AS n FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId" WHERE ${where}`.then((r) => r[0]?.n ?? 0);
    ids = (skip, take) =>
      prisma.$queryRaw<{ id: string }[]>`
        SELECT c.id FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId" WHERE ${where}
        GROUP BY c.id, c.name ORDER BY c.name, c.id LIMIT ${take} OFFSET ${skip}`.then((r) => r.map((x) => x.id));
  } else {
    const where: Prisma.ClientWhereInput = {
      AND: [
        await clientWhere(req, slice),
        ...(list === "none" ? [{ NOT: { spocs: { some: await spocWhere(req, slice) } } }] : []),
        ...(find ? [{ OR: [{ name: { contains: find, mode: "insensitive" as const } }, ...(caspaId ? [{ legacyCaspaId: caspaId }] : [])] }] : []),
      ],
    };
    count = () => prisma.client.count({ where });
    ids = (skip, take) =>
      prisma.client.findMany({ where, select: { id: true }, orderBy: [{ name: "asc" }, { id: "asc" }], skip, take }).then((r) => r.map((x) => x.id));
  }

  /** the rows of these clients, in the order given */
  const rowsOf = async (page: string[]) => {
    const [clients, skilling, placement, people] = await Promise.all([
      prisma.client.findMany({ where: { id: { in: page } }, select: SELECT }),
      programLines("skilling", page),
      programLines("placement", page),
      list === "all" || list === "none"
        ? Promise.resolve([])
        : prisma.clientAssignment.findMany({
            where: { clientId: { in: page }, endedAt: null },
            select: { clientId: true, user: { select: { firstName: true, lastName: true } } },
            orderBy: { assignedAt: "asc" },
          }),
    ]);
    const byId = new Map(clients.map((c) => [c.id, c]));
    const who = new Map<string, Set<string>>();
    for (const p of people) who.set(p.clientId, (who.get(p.clientId) ?? new Set()).add(`${p.user.firstName} ${p.user.lastName ?? ""}`.trim()));
    return page.flatMap((id) => {
      const c = byId.get(id);
      if (!c) return [];
      return [
        {
          id,
          caspaId: c.legacyCaspaId,
          name: c.name,
          industry: c.company?.industry?.label ?? null,
          state: c.locations[0]?.state ?? null,
          category: c.company?.category?.label ?? null,
          csrSpentRs: c.csr?.latestSpentRs != null ? Number(c.csr.latestSpentRs) : null,
          csrFy: c.csr?.latestFy ?? null,
          skilling: skilling.get(id)?.n ?? 0,
          placement: placement.get(id)?.n ?? 0,
          assignedTo: [...(who.get(id) ?? [])],
        },
      ];
    });
  };

  if (download) {
    const named = list === "assigned";
    const cell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const what = { all: "All_Clients_in_Scope", none: "Clients_without_SPOC", assigned: "Assigned_Clients", unassigned: "Unassigned_Clients" }[list];
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${what}_${new Date().toISOString().slice(0, 10)}.csv"`);
    const head = ["Client ID", "Client Name", "Industry", "State", "Client Category", "CSR Spent", "Skilling Programs", "Placement Execution", ...(named ? ["Assigned To"] : [])];
    // the whole book takes longer than the proxy waits in silence, so the file goes out piece by piece
    const all = await ids(0, 1_000_000);
    res.write("\ufeff" + head.map(cell).join(","));
    try {
      for (let i = 0; i < all.length; i += 2 * CHUNK) {
        const parts = await Promise.all([rowsOf(all.slice(i, i + CHUNK)), rowsOf(all.slice(i + CHUNK, i + 2 * CHUNK))]);
        const lines = parts
          .flat()
          .map((c) => [c.caspaId, c.name, c.industry, c.state, c.category ?? "N/A", c.csrSpentRs, c.skilling, c.placement, ...(named ? [c.assignedTo.join(", ")] : [])].map(cell).join(","));
        if (lines.length) res.write("\n" + lines.join("\n"));
      }
    } catch (err) {
      // half a file must fail in the browser, not look complete
      console.error("[scope-clients] download stopped", err);
      return res.destroy();
    }
    return res.end();
  }
  const [total, rows] = await Promise.all([count(), ids((page - 1) * PAGE, PAGE).then(rowsOf)]);
  res.json({ success: true, data: { total, rows } });
};
