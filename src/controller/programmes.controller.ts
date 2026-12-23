import type { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { clientScopeWhere } from "@/services/scope.service";
import { listSpocsQuery, type ListSpocsQuery } from "@/validators/client.validators";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";
import { notFound } from "@/utils/httpError";

/**
 * CASPA programme + CSR Spent lists (view_spoc_csr_dashboard.php):
 *  - B8 client_programs   → GET /clients/:id/programmes   the Skilling / Placement entries of one client
 *  - C3 program_clients   → GET /clients/programmes       every CSR-list client with / without them, CSV one row per programme
 *  - B9 csr_clients       → GET /spocs/csr-spent          clients behind the filtered SPOCs with their CSR Spent (chosen FY, else latest)
 * Skilling / Placement are CASPA's tbl_csr.skilling_programs / placement_programs JSON, migrated as-is into ClientCsr.
 */

type Entry = Record<string, string>;
/** CASPA b2ispoc_parsePrograms: list (or one object) of entries, arrays joined, blanks dropped */
export const parsePrograms = (raw: unknown): Entry[] => {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : [];
  const out: Entry[] = [];
  for (const e of list) {
    if (!e || typeof e !== "object" || Array.isArray(e)) continue;
    const clean: Entry = {};
    let any = false;
    for (const [k, v] of Object.entries(e as Record<string, unknown>)) {
      const s = Array.isArray(v) ? v.map(String).join(", ") : v == null ? "" : String(v).trim();
      if (s) any = true;
      clean[k] = s;
    }
    if (any) out.push(clean);
  }
  return out;
};

/** placement "added_by" is a CASPA user id → the person's name */
const withAdders = async (entries: Entry[][]) => {
  const ids = [...new Set(entries.flat().map((e) => Number(e.added_by)).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return;
  const users = await prisma.user.findMany({
    where: { legacyCaspaId: { in: ids } },
    select: { legacyCaspaId: true, firstName: true, lastName: true },
  });
  const names = new Map(users.map((u) => [String(u.legacyCaspaId), `${u.firstName} ${u.lastName ?? ""}`.trim()]));
  for (const e of entries.flat()) if (e.added_by && names.has(e.added_by)) e.added_by = names.get(e.added_by)!;
};

export const SKILLING_COLS = { fy: "FY", program: "Program", dev_sector: "Development Sector", csr_sub_dev_sector: "Sub-sector", sdg: "SDG", csr_state: "State", csr_district: "District", locations: "Locations", budget: "Budget", beneficiaries: "Beneficiaries" } as const;
export const PLACEMENT_COLS = { job_title: "Job Title", job_type: "Job Type", location: "Location", experience: "Experience", vendor_name: "Vendor", competitor: "Competitor", added_by: "Added By", added_at: "Added At" } as const;

// ── B8 ──
export const clientProgrammes = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const c = await prisma.client.findFirst({
    where: { AND: [{ id }, await clientScopeWhere(req.user, req.scope!)] },
    select: { id: true, name: true, csr: { select: { skillingPrograms: true, placementPrograms: true } } },
  });
  if (!c) throw notFound("Client");
  const skilling = parsePrograms(c.csr?.skillingPrograms);
  const placement = parsePrograms(c.csr?.placementPrograms);
  await withAdders([placement]);
  res.json({ success: true, data: { id: c.id, name: c.name, skilling, placement } });
};

// ── C3 ──
export const programmeClientsQuery = z.object({
  key: z.enum(["skilling", "placement"]).default("skilling"),
  state: z.enum(["has", "no", "all"]).default("has"),
  q: z.string().trim().max(200).optional(),
  export: z.enum(["1"]).optional(),
});

export const programmeClients = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof programmeClientsQuery>;
  if (q.export && !(req.user.isSuperAdmin || req.permissions?.["clients.assign"]))
    return res.status(403).json({ success: false, message: "Download is for admins", code: "FORBIDDEN" });
  // CASPA's universe: the CSR list (tbl_csr) clients in the asker's scope = its "Total Clients" card
  const rows = await prisma.client.findMany({
    where: {
      AND: [
        await clientScopeWhere(req.user, req.scope!),
        { csr: { isNot: null } },
        ...(q.q ? [{ name: { contains: q.q, mode: "insensitive" as const } }] : []),
      ],
    },
    select: {
      id: true,
      name: true,
      legacyCaspaId: true,
      company: { select: { industry: { select: { label: true } }, category: { select: { label: true } } } },
      // the JSON only for the download — reading 1,300 programme blobs costs seconds
      ...(q.export && { csr: { select: { skillingPrograms: true, placementPrograms: true } } }),
      locations: { where: { isActive: true }, orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }], take: 1, select: { state: true } },
      _count: { select: { spocs: { where: { isActive: true } } } },
    },
    orderBy: { name: "asc" },
  });
  const counted = q.export ? null : await countPrograms(q.key, rows.map((c) => c.id));
  const all = rows.map((c) => {
    const csr = (c as { csr?: { skillingPrograms: unknown; placementPrograms: unknown } | null }).csr;
    const entries = counted ? [] : parsePrograms(q.key === "skilling" ? csr?.skillingPrograms : csr?.placementPrograms);
    const n = counted ? (counted.get(c.id)?.n ?? 0) : entries.length;
    return {
      id: c.id,
      caspaId: c.legacyCaspaId,
      name: c.name,
      industry: c.company?.industry?.label ?? null,
      category: c.company?.category?.label ?? null,
      state: c.locations[0]?.state ?? null,
      spocs: c._count.spocs,
      n,
      preview: counted?.get(c.id)?.preview ?? [],
      entries,
    };
  });
  const hasN = all.filter((c) => c.n).length;
  const list = all.filter((c) => (q.state === "has" ? c.n : q.state === "no" ? !c.n : true));
  if (q.key === "placement" && q.export) await withAdders(list.map((c) => c.entries));

  if (q.export) {
    const cols = q.key === "skilling" ? SKILLING_COLS : PLACEMENT_COLS;
    const label = q.key === "skilling" ? "Skilling Programs" : "Placement Execution";
    const cell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const head = ["Client ID", "Client Name", "Industry", "Client Category", "State", "SPOC Count", `${label} Count`, ...(q.state !== "no" ? Object.values(cols) : [])];
    const lines: string[] = [];
    for (const c of list) {
      const base = [c.caspaId ?? "", c.name, c.industry, c.category, c.state, c.spocs, c.entries.length];
      if (q.state === "no" || !c.entries.length) lines.push(base.map(cell).join(","));
      else for (const e of c.entries) lines.push([...base, ...Object.keys(cols).map((k) => e[k] ?? "")].map(cell).join(","));
    }
    const fname = `${label.replace(/ /g, "_")}_${q.state === "has" ? "Having" : q.state === "no" ? "Not_Having" : "All"}_${new Date().toISOString().slice(0, 10)}.csv`;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fname}"`);
    return res.send("﻿" + [head.map(cell).join(","), ...lines].join("\n"));
  }
  res.json({
    success: true,
    data: {
      // counts + a 3-line preview only; the pop-up loads one client's entries (GET /clients/:id/programmes)
      clients: list.map(({ entries: _e, n, ...c }) => ({ ...c, entryCount: n })),
      counts: { has: hasN, no: all.length - hasN, all: all.length },
    },
  });
};

/** per client: entries with any non-blank value (= parsePrograms) + the first 3 names, counted in SQL */
const countPrograms = async (key: "skilling" | "placement", ids: string[]) => {
  if (!ids.length) return new Map<string, { n: number; preview: string[] }>();
  const col = Prisma.raw(key === "skilling" ? `"skillingPrograms"` : `"placementPrograms"`);
  const label = Prisma.raw(key === "skilling" ? `coalesce(nullif(btrim(e->>'program'), ''), e->>'dev_sector', '')` : `coalesce(e->>'job_title', '')`);
  const rows = await prisma.$queryRaw<{ id: string; n: bigint; preview: string[] | null }[]>`
    WITH t AS (
      SELECT "clientId" AS id,
             CASE jsonb_typeof(${col}) WHEN 'array' THEN ${col} WHEN 'object' THEN jsonb_build_array(${col}) ELSE '[]'::jsonb END AS arr
      FROM "ClientCsr" WHERE "clientId" = ANY(${ids})
    ), e AS (
      SELECT t.id, x.e, x.ord FROM t, jsonb_array_elements(t.arr) WITH ORDINALITY AS x(e, ord)
      WHERE jsonb_typeof(x.e) = 'object'
        AND EXISTS (SELECT 1 FROM jsonb_each_text(x.e) kv WHERE btrim(coalesce(kv.value, '')) <> '')
    )
    SELECT id, count(*) AS n, (array_agg(${label} ORDER BY ord))[1:3] AS preview FROM e GROUP BY id`;
  return new Map(rows.map((r) => [r.id, { n: Number(r.n), preview: r.preview ?? [] }]));
};

// ── B9 ──
export const csrSpentQuery = listSpocsQuery.omit({ sortBy: true, sortDir: true, page: true, limit: true });

export const csrSpentClients = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof csrSpentQuery>;
  const where = await spocListWhere(req, { ...EMPTY_LIST_QUERY, ...q } as unknown as ListSpocsQuery);
  const ids = (await prisma.clientSpoc.groupBy({ by: ["clientId"], where })).map((r) => r.clientId);
  const fys = (q.csrFy ?? []).filter(Boolean);
  const fin = ids.length
    ? await prisma.clientCsrFinancial.findMany({
        where: { clientId: { in: ids }, spentRs: { not: null }, ...(fys.length && { fy: { in: fys } }) },
        select: { clientId: true, fy: true, spentRs: true },
        orderBy: { fy: "desc" },
      })
    : [];
  // CASPA: the FY picked in the "CSR Spent FY" filter (first match in the picked order), else the latest FY
  const pick = new Map<string, { fy: string; amount: number }>();
  const rank = (fy: string) => (fys.length ? fys.indexOf(fy) : 0);
  for (const f of fin) {
    const cur = pick.get(f.clientId);
    if (!cur || rank(f.fy) < rank(cur.fy)) pick.set(f.clientId, { fy: f.fy, amount: Number(f.spentRs) });
  }
  const clients = pick.size
    ? await prisma.client.findMany({
        where: { id: { in: [...pick.keys()] } },
        select: {
          id: true,
          name: true,
          legacyCaspaId: true,
          assignments: { where: { endedAt: null, role: "SALES" }, select: { user: { select: { firstName: true, lastName: true } } } },
        },
      })
    : [];
  const rows = clients
    .map((c) => ({
      id: c.id,
      caspaId: c.legacyCaspaId,
      name: c.name,
      sales: c.assignments.map((a) => `${a.user.firstName} ${a.user.lastName ?? ""}`.trim()),
      ...pick.get(c.id)!,
    }))
    .sort((a, b) => b.amount - a.amount);
  res.json({
    success: true,
    data: { clients: rows, fy: fys.length ? fys.join(", ") : "latest", total: rows.reduce((n, r) => n + r.amount, 0), inView: ids.length },
  });
};
