// File: mailStatus.controller.ts
// Path: src/controller/mailStatus.controller.ts
//
// CASPA's campaign screen, read-only tabs (view_spoc_csr_dashboard.php):
//   E2 Mail Status   (mail_stages ?reach=1)   SPOCs who received First Contact / Follow-up 1–5, and the
//                                             never-contacted ones — a chip narrows the workspace list (?mailStage=)
//   E3 Coverage      (camp_coverage + _list)  Total Clients / Total SPOCs / Done (no SPOC left never-contacted)
//                                             / Not Done, with the clients behind each
// Both follow every workspace filter and only count SPOCs with a usable email, as CASPA does.
//
//   GET /spocs/mail-status            { stages, coverage }
//   GET /spocs/mail-status/clients    ?which=clients|done|notdone → per client: SPOCs, mailed, never contacted

import { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";
import { mailStageWhere, mailableSpoc, neverMailed } from "@/controller/spocClientFilters";
import { listSpocsQuery, type ListSpocsQuery } from "@/validators/client.validators";

const base = listSpocsQuery.omit({ sortBy: true, sortDir: true, page: true, limit: true, mailStage: true });
export const mailStatusQuery = base;
export const mailStatusClientsQuery = base.extend({ which: z.enum(["clients", "done", "notdone"]).default("clients") });

const slice = async (req: Request) => {
  const q = req.validatedQuery as ListSpocsQuery;
  const where = await spocListWhere(req, { ...EMPTY_LIST_QUERY, ...q, mailStage: undefined } as ListSpocsQuery);
  return { AND: [where, mailableSpoc] } as Prisma.ClientSpocWhereInput;
};

/** per client: mailable SPOCs and the never-contacted ones */
const perClient = async (where: Prisma.ClientSpocWhereInput) => {
  const [all, fresh] = await Promise.all([
    prisma.clientSpoc.groupBy({ by: ["clientId"], where, _count: { _all: true } }),
    prisma.clientSpoc.groupBy({ by: ["clientId"], where: { AND: [where, neverMailed] }, _count: { _all: true } }),
  ]);
  const f = new Map(fresh.map((r) => [r.clientId, r._count._all]));
  return all.map((r) => ({ clientId: r.clientId, spocs: r._count._all, fresh: f.get(r.clientId) ?? 0 }));
};

export const mailStatus = async (req: Request, res: Response) => {
  const where = await slice(req);
  const keys = ["fresh", "s0", "s1", "s2", "s3", "s4", "s5"] as const;
  const [counts, clients] = await Promise.all([
    Promise.all(keys.map((k) => prisma.clientSpoc.count({ where: { AND: [where, mailStageWhere(k)] } }))),
    perClient(where),
  ]);
  const totalSpocs = clients.reduce((a, c) => a + c.spocs, 0);
  const freshSpocs = clients.reduce((a, c) => a + c.fresh, 0);
  res.json({
    success: true,
    data: {
      stages: Object.fromEntries(keys.map((k, i) => [k, counts[i]])),
      coverage: {
        totalClients: clients.length,
        totalSpocs,
        freshSpocs,
        mailedSpocs: totalSpocs - freshSpocs,
        doneClients: clients.filter((c) => c.fresh === 0).length,
        notDoneClients: clients.filter((c) => c.fresh > 0).length,
      },
    },
  });
};

export const mailStatusClients = async (req: Request, res: Response) => {
  const { which } = req.validatedQuery as { which: "clients" | "done" | "notdone" };
  const rows = (await perClient(await slice(req))).filter((c) =>
    which === "done" ? c.fresh === 0 : which === "notdone" ? c.fresh > 0 : true,
  );
  const names = await prisma.client.findMany({
    where: { id: { in: rows.map((r) => r.clientId) } },
    select: { id: true, name: true, legacyCaspaId: true },
  });
  const byId = new Map(names.map((c) => [c.id, c]));
  const data = rows
    .map((r) => ({
      id: r.clientId,
      name: byId.get(r.clientId)?.name ?? "—",
      caspaId: byId.get(r.clientId)?.legacyCaspaId ?? null,
      spocs: r.spocs,
      mailed: r.spocs - r.fresh,
      fresh: r.fresh,
    }))
    .sort((a, b) => b.fresh - a.fresh || a.name.localeCompare(b.name));
  res.json({ success: true, data });
};
