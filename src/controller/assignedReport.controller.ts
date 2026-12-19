import type { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { clientScopeWhere } from "@/services/scope.service";
import { listSpocsQuery, type ListSpocsQuery } from "@/validators/client.validators";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";
import { ApiError } from "@/utils/httpError";

/**
 * CASPA 🧭 Assigned Report (view_spoc_csr_dashboard.php b2ispoc_handleAssignedReport / _Spocs):
 * Sales Person × Client Category × Developer. Sales Person = the client's Assigned Sales
 * (ClientAssignment role SALES = tbl_csr.assign_sales + assign_csr), Developer = role DEVELOPER
 * (tbl_csr.assign_to, usertype 35). Clients = the CSR-list clients in scope (with or without SPOCs)
 * plus any client of the filtered SPOCs; SPOC numbers come from the filtered SPOC slice.
 * Admins + clients.assign only; a non-admin sees only their own Developer rows.
 * The grouping, the three multi-selects, totals and paging run in the browser, as in CASPA.
 */
export const assignedReportQuery = listSpocsQuery.omit({ sortBy: true, sortDir: true, page: true, limit: true });
type Q = z.infer<typeof assignedReportQuery>;

const canView = (req: Request) => req.user.isSuperAdmin || !!req.permissions?.["clients.assign"];
const present = (f: "email" | "phone"): Prisma.ClientSpocWhereInput => ({ AND: [{ [f]: { not: null } }, { [f]: { not: "" } }] });
// client-level filters narrow the client list itself (CASPA b2ispoc_buildClientOnlyWhere)
const CLIENT_LEVEL = ["clientCategoryId", "csrCategory"] as const;

export const assignedReport = async (req: Request, res: Response) => {
  if (!canView(req)) throw ApiError(403, "The Assigned Report is for admins", "FORBIDDEN");
  const q = req.validatedQuery as Q;
  const where = await spocListWhere(req, { ...EMPTY_LIST_QUERY, ...q } as unknown as ListSpocsQuery);
  const count = (w?: Prisma.ClientSpocWhereInput) =>
    prisma.clientSpoc.groupBy({ by: ["clientId"], where: w ? { AND: [where, w] } : where, _count: { _all: true } });
  const [all, em, mob, both] = await Promise.all([count(), count(present("email")), count(present("phone")), count({ AND: [present("email"), present("phone")] })]);
  const m = (rs: typeof all) => new Map(rs.map((r) => [r.clientId, r._count._all]));
  const [allM, emM, mobM, bothM] = [m(all), m(em), m(mob), m(both)];

  const clientFiltered = CLIENT_LEVEL.some((k) => (q as unknown as Record<string, unknown>)[k] && (((q as unknown as Record<string, unknown[]>)[k])?.length ?? 0) > 0);
  const ids = new Set(all.map((r) => r.clientId));
  if (!clientFiltered) {
    const csr = await prisma.client.findMany({
      where: { AND: [await clientScopeWhere(req.user, req.scope!), { csr: { isNot: null } }, { deletedAt: null }] },
      select: { id: true },
    });
    for (const c of csr) ids.add(c.id);
  }
  const clients = await prisma.client.findMany({
    where: { id: { in: [...ids] } },
    select: {
      id: true,
      name: true,
      legacyCaspaId: true,
      company: { select: { category: { select: { label: true } } } },
      assignments: { where: { endedAt: null }, select: { userId: true, role: true } },
    },
  });
  const meOnly = req.user.isSuperAdmin ? null : req.user.id;
  const people = new Set<string>();
  const rows = clients.map((c) => {
    const sales = [...new Set(c.assignments.filter((a) => a.role === "SALES").map((a) => a.userId))];
    const devs = [...new Set(c.assignments.filter((a) => a.role === "DEVELOPER" && (!meOnly || a.userId === meOnly)).map((a) => a.userId))];
    for (const u of [...sales, ...devs]) people.add(u);
    return {
      id: c.id,
      caspaId: c.legacyCaspaId,
      name: c.name,
      cat: c.company?.category?.label?.trim() || "(No Category)",
      sales,
      devs,
      spocs: allM.get(c.id) ?? 0,
      email: emM.get(c.id) ?? 0,
      mobile: mobM.get(c.id) ?? 0,
      both: bothM.get(c.id) ?? 0,
    };
  });
  const users = await prisma.user.findMany({ where: { id: { in: [...people] } }, select: { id: true, firstName: true, lastName: true } });
  res.json({
    success: true,
    data: {
      clients: rows,
      names: Object.fromEntries(users.map((u) => [u.id, `${u.firstName} ${u.lastName ?? ""}`.trim()])),
      devOnlyMe: !!meOnly,
    },
  });
};

export const assignedSpocsBody = z.object({
  clientIds: z.array(z.string().uuid()).min(1).max(5000),
  kind: z.enum(["all", "email", "mobile", "both", "dist"]).default("all"),
});

/** the SPOCs behind a number (same filters + these clients) */
export const assignedReportSpocs = async (req: Request, res: Response) => {
  if (!canView(req)) throw ApiError(403, "The Assigned Report is for admins", "FORBIDDEN");
  const q = req.validatedQuery as Q;
  const b = req.validatedBody as z.infer<typeof assignedSpocsBody>;
  const where = await spocListWhere(req, { ...EMPTY_LIST_QUERY, ...q } as unknown as ListSpocsQuery);
  const kind: Prisma.ClientSpocWhereInput =
    b.kind === "email" ? present("email")
    : b.kind === "mobile" ? present("phone")
    : b.kind === "both" ? { AND: [present("email"), present("phone")] }
    : b.kind === "dist" ? { distanceKm: { not: null } }
    : {};
  const LIMIT = 10_000;
  const rows = await prisma.clientSpoc.findMany({
    where: { AND: [where, kind, { clientId: { in: b.clientIds } }] },
    select: {
      id: true, legacyCaspaId: true, firstName: true, lastName: true, designation: true, email: true, phone: true, state: true, distanceKm: true,
      client: { select: { id: true, name: true, legacyCaspaId: true, company: { select: { category: { select: { label: true } } } } } },
    },
    orderBy: [{ client: { name: "asc" } }, { firstName: "asc" }],
    take: LIMIT + 1,
  });
  res.json({
    success: true,
    data: {
      truncated: rows.length > LIMIT,
      rows: rows.slice(0, LIMIT).map((s) => ({
        id: s.id, caspaId: s.legacyCaspaId, name: `${s.firstName} ${s.lastName ?? ""}`.trim(), designation: s.designation,
        email: s.email, phone: s.phone, state: s.state, distanceKm: s.distanceKm == null ? null : Number(s.distanceKm),
        client: { id: s.client.id, caspaId: s.client.legacyCaspaId, name: s.client.name, cat: s.client.company?.category?.label ?? null },
      })),
    },
  });
};
