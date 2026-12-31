// File: personalMail.controller.ts
// Path: src/controller/personalMail.controller.ts
//
// F2 + F3 — personalised mails (CASPA ?api=ptpl_readiness / ptpl_generate and the page's generation queue).
//   POST /personal-mails/readiness   {spocIds, category}  per client, what the mails would be written from:
//                                               CSR = reports, programmes, CSR figures; KaaS = Tech Stack (read, to
//                                               see that it can be) + Training Programs. No AI.
//   GET  /personal-mails/models                  the models the person may pick, with prices; which lines are on
//   POST /personal-mails/queue       {spocIds, category, model, allowMissing, regenerate}  one job per SPOC
//   GET  /personal-mails/queue                   my jobs: counts by status, cost, the latest 200
//   POST /personal-mails/queue/pause | resume | clear
// Written for CSR and KaaS SPOCs with the person's OWN Claude key. TaaS needs AI Agent 3, not connected yet.
// KaaS stays off until the server has KAAS_MAILS_LIVE=1: everything here works, nothing is queued or written.

import { Request, Response } from "express";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { ApiError } from "@/utils/httpError";
import { scopeOf } from "@/controller/spoc.controller";
import { PTPL_DEFAULT_MODEL, PTPL_MODELS } from "@/services/ai/mailClaude";
import { KAAS_OFF, kaasMailsOn, kaasReadiness } from "@/services/ai/kaas/write";

const MAX = 50; // CASPA B2I_PTPL_MAX: SPOCs per click

const idsBody = z.object({ spocIds: z.array(z.string().uuid()).min(1).max(500), category: z.enum(["CSR", "KaaS"]).default("CSR") });
export const readinessBody = idsBody;

export const readiness = async (req: Request, res: Response) => {
  const { spocIds, category } = req.validatedBody as z.infer<typeof idsBody>;
  const spocs = await prisma.clientSpoc.findMany({
    where: { AND: [{ id: { in: spocIds } }, await scopeOf(req)] },
    select: { id: true, clientId: true, client: { select: { name: true } }, personalTemplates: { where: { category }, select: { id: true } } },
  });
  const clientIds = [...new Set(spocs.map((s) => s.clientId))];
  const by = new Map<string, { clientId: string; clientName: string; people: number; spocIds: string[]; written: number }>();
  for (const s of spocs) {
    const c = by.get(s.clientId) ?? { clientId: s.clientId, clientName: s.client.name, people: 0, spocIds: [], written: 0 };
    c.people++;
    c.spocIds.push(s.id);
    if (s.personalTemplates.length) c.written++;
    by.set(s.clientId, c);
  }
  const has = category === "KaaS" ? await kaasReadiness(clientIds) : await csrReadiness(clientIds);
  res.json({
    success: true,
    data: { notInScope: spocIds.length - spocs.length, clients: [...by.values()].map((c) => ({ ...c, ...has.get(c.clientId) })) },
  });
};

/** client → its reports, programmes and years with CSR figures */
async function csrReadiness(clientIds: string[]) {
  const [docs, progs, figs, csr] = await Promise.all([
    prisma.clientDocument.groupBy({ by: ["clientId"], where: { clientId: { in: clientIds } }, _count: { _all: true } }),
    prisma.clientCsrProgram.groupBy({ by: ["clientId"], where: { clientId: { in: clientIds } }, _count: { _all: true } }),
    prisma.clientCsrFinancial.groupBy({
      by: ["clientId"],
      where: { clientId: { in: clientIds }, OR: [{ spentRs: { not: null } }, { budgetRs: { not: null } }] },
      _count: { _all: true },
    }),
    prisma.clientCsr.findMany({ where: { clientId: { in: clientIds } }, select: { clientId: true, skillingPrograms: true } }),
  ]);
  const n = (rows: { clientId: string; _count: { _all: number } }[]) => new Map(rows.map((r) => [r.clientId, r._count._all]));
  const d = n(docs), p = n(progs), f = n(figs);
  const sk = new Map(csr.map((c) => [c.clientId, Array.isArray(c.skillingPrograms) ? c.skillingPrograms.length : 0]));
  return new Map(
    clientIds.map((id) => [id, { reports: d.get(id) ?? 0, programmes: (p.get(id) ?? 0) + (sk.get(id) ?? 0), figures: f.get(id) ?? 0 }]),
  );
}

export const listModels = async (_req: Request, res: Response) => {
  res.json({
    success: true,
    data: {
      default: PTPL_DEFAULT_MODEL,
      on: { CSR: true, KaaS: kaasMailsOn() },
      models: Object.entries(PTPL_MODELS).map(([id, m]) => ({ id, label: m.label, inPer1M: m.inPer1M, outPer1M: m.outPer1M })),
    },
  });
};

export const queueBody = idsBody.extend({
  model: z.string().optional(),
  allowMissing: z.boolean().optional(),
  /** write again for SPOCs that already have saved mails */
  regenerate: z.boolean().optional(),
});
export const queueAdd = async (req: Request, res: Response) => {
  const b = req.validatedBody as z.infer<typeof queueBody>;
  const { category } = b;
  if (category === "KaaS" && !kaasMailsOn()) throw ApiError(409, KAAS_OFF, "KAAS_OFF");
  const model = b.model ?? PTPL_DEFAULT_MODEL;
  if (!PTPL_MODELS[model]) throw ApiError(400, "Unknown model", "BAD_MODEL");
  const own = await prisma.userAiKey.findUnique({ where: { userId: req.user.id }, select: { userId: true } });
  if (!own) throw ApiError(400, "Add your own Claude key first (🔑 My Claude key) — mails are written with each person's own key", "NO_KEY");
  if (b.spocIds.length > MAX) throw ApiError(400, `At most ${MAX} SPOCs at a time`, "TOO_MANY");

  const inScope = await prisma.clientSpoc.findMany({
    where: { AND: [{ id: { in: b.spocIds } }, await scopeOf(req)] },
    select: { id: true, personalTemplates: { where: { category }, select: { id: true } } },
  });
  const open = new Set(
    (await prisma.ptplJob.findMany({ where: { spocId: { in: b.spocIds }, status: { in: ["queued", "paused", "running"] } }, select: { spocId: true } })).map(
      (j) => j.spocId,
    ),
  );
  const skipped = { notInScope: b.spocIds.length - inScope.length, alreadyQueued: 0, alreadyWritten: 0 };
  const add: string[] = [];
  for (const s of inScope) {
    if (open.has(s.id)) skipped.alreadyQueued++;
    else if (s.personalTemplates.length && !b.regenerate) skipped.alreadyWritten++;
    else add.push(s.id);
  }
  if (add.length)
    await prisma.ptplJob.createMany({
      data: add.map((spocId) => ({ tenantId: req.user.tenantId, userId: req.user.id, spocId, category, model, allowMissing: !!b.allowMissing })),
    });
  res.status(201).json({ success: true, data: { queued: add.length, skipped } });
};

export const queueList = async (req: Request, res: Response) => {
  const mine = { userId: req.user.id };
  const [byStatus, cost, jobs] = await Promise.all([
    prisma.ptplJob.groupBy({ by: ["status"], where: mine, _count: { _all: true } }),
    prisma.ptplJob.aggregate({ where: mine, _sum: { costUsd: true } }),
    prisma.ptplJob.findMany({ where: mine, orderBy: { createdAt: "desc" }, take: 200 }),
  ]);
  const spocs = await prisma.clientSpoc.findMany({
    where: { id: { in: [...new Set(jobs.map((j) => j.spocId))] } },
    select: { id: true, firstName: true, lastName: true, designation: true, client: { select: { name: true } } },
  });
  const sp = new Map(spocs.map((s) => [s.id, s]));
  res.json({
    success: true,
    data: {
      counts: Object.fromEntries(byStatus.map((r) => [r.status, r._count._all])),
      costUsd: Number(cost._sum.costUsd ?? 0),
      jobs: jobs.map((j) => {
        const s = sp.get(j.spocId);
        return {
          id: j.id, spocId: j.spocId, status: j.status, why: j.why, model: j.model, costUsd: Number(j.costUsd),
          createdAt: j.createdAt, finishedAt: j.finishedAt,
          spocName: s ? [s.firstName, s.lastName].filter(Boolean).join(" ") : null, designation: s?.designation ?? null, clientName: s?.client.name ?? null,
        };
      }),
    },
  });
};

const flip = (from: string[], to: string) => async (req: Request, res: Response) => {
  const r = await prisma.ptplJob.updateMany({ where: { userId: req.user.id, status: { in: from } }, data: { status: to, ...(to === "cancelled" && { finishedAt: new Date() }) } });
  res.json({ success: true, data: { changed: r.count } });
};
/** ⏸ pause: what hasn't started waits; ▶ resume; 🗑 clear: drop everything not started */
export const queuePause = flip(["queued"], "paused");
export const queueResume = flip(["paused"], "queued");
export const queueClear = flip(["queued", "paused"], "cancelled");
