// File: rosterColumns.controller.ts
// Path: src/controller/rosterColumns.controller.ts
//
// POST /spocs/client-cins { clientIds } → { clientId: cin } — the roster's optional "CIN Number" column, asked for only
// while that column is shown. Only clients of SPOCs this person may see; nothing for a role CIN is hidden from
// (Column access, on the Clients table or on this one).

import type { Request, Response } from "express";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { hiddenColumnsFor } from "@/controller/columnAccess.controller";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";

export const clientCinsBody = z.object({ clientIds: z.array(z.string().uuid()).min(1).max(500) });

export const clientCins = async (req: Request, res: Response) => {
  const { clientIds } = req.validatedBody as z.infer<typeof clientCinsBody>;
  const [onClients, here] = await Promise.all([hiddenColumnsFor("clients", req.user), hiddenColumnsFor("workspace", req.user)]);
  if (onClients.has("cin") || here.has("cin")) {
    res.json({ success: true, data: {} });
    return;
  }
  const rows = await prisma.clientCompany.findMany({
    where: {
      clientId: { in: clientIds },
      cin: { not: null },
      client: { deletedAt: null, ...(req.scope !== "ALL" && { spocs: { some: await spocListWhere(req, EMPTY_LIST_QUERY) } }) },
    },
    select: { clientId: true, cin: true },
  });
  res.json({ success: true, data: Object.fromEntries(rows.map((r) => [r.clientId, r.cin])) });
};
