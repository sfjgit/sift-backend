// File: personalTemplate.controller.ts
// Path: src/controller/personalTemplate.controller.ts
//
// CASPA's Templates tab (view_spoc_csr_dashboard.php ?api=ptpl_store, b2ispoc_handlePtplStore L4258):
// the personalised mails written for one SPOC (First Contact + follow-ups), kept so the same SPOC is never
// written — and paid for — twice.
//   list            the saved templates you may see (yours; every one for admins), under the workspace filters
//                   (CASPA: segment tab, SPOC By, Assigned CSR; ?nofilter=1 = none), newest first
//   regenerate      "Regenerate this mail": one mail of a KaaS set written again with your own Claude key, saved in place
//   delete          the ticked ones (yours only, unless admin)
//   clear           every one of yours (CASPA act=clear)
//   backup          super admins: every saved template as JSON (CASPA backup_download)
//   purge           super admins: copy every template last saved before a day to the backup table, then delete them
//                   (CASPA purge_old: nothing is deleted if the copy is short)
// "Assigned" = this template's text already went into a campaign for this SPOC: a First Contact recipient
// whose subject equals the template's first subject (CASPA matches tbl_campaign_log.fm_sub). Rewritten
// later, the subject changes and the template can be used again.

import { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { ApiError, notFound } from "@/utils/httpError";
import { spocScopeWhere } from "@/services/scope.service";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";
import { listSpocsQuery, type ListSpocsQuery } from "@/validators/client.validators";
import { userClaudeKey } from "@/controller/myAiKey.controller";
import { PersonalMailError, PTPL_DEFAULT_MODEL, PTPL_MODELS } from "@/services/ai/mailClaude";
import { KAAS_OFF, kaasMailsOn, rewriteKaasMail, STAGES, type StageKey } from "@/services/ai/kaas/write";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const LIMIT = 5000;

export const personalTemplateQuery = listSpocsQuery
  .omit({ sortBy: true, sortDir: true, page: true, limit: true })
  .extend({
    /// CASPA nofilter=1: ignore the workspace filters (visibility still applies)
    nofilter: z.string().optional().transform((v) => v === "1" || v === "true"),
    /// last saved between (India days)
    from: z.string().regex(DAY).optional(),
    to: z.string().regex(DAY).optional(),
  });
export const personalTemplateIdsBody = z.object({ ids: z.array(z.string().uuid()).min(1).max(5000) });
export const personalTemplatePurgeBody = z.object({
  /// delete every template last saved BEFORE this India day
  before: z.string().regex(DAY),
});

export const personalTemplateRegenBody = z.object({ stage: z.enum(STAGES), model: z.string().optional() });

/** sees every saved template of the SPOCs in scope; deleting someone else's is isAdmin's */
const isWide = (req: Request) => req.user.isSuperAdmin || !!req.permissions?.["outreach.read"];
/** backup / purge / deleting other people's — super admins only (user, 30 Dec 2026; CASPA: admins only) */
const isAdmin = (req: Request) => req.user.isSuperAdmin;
const mine = (req: Request): Prisma.PersonalTemplateWhereInput => (isWide(req) ? {} : { createdById: req.user.id });

const istDay = (d: string) => new Date(`${d}T00:00:00+05:30`);
const norm = (s: string | null | undefined) =>
  (s ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
const fullName = (p: { firstName: string; lastName: string | null } | null | undefined) =>
  p ? `${p.firstName} ${p.lastName ?? ""}`.trim() : null;

type Stage = { stage: string; subject: string | null; body: string };
const stagesOf = (v: Prisma.JsonValue): Stage[] => (Array.isArray(v) ? (v as unknown as Stage[]) : []);

// ── GET /campaigns/saved-templates
export const listPersonalTemplates = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof personalTemplateQuery>;
  const spocWhere = q.nofilter
    ? await spocScopeWhere(req.user, req.scope!)
    : await spocListWhere(req, { ...EMPTY_LIST_QUERY, ...q } as unknown as ListSpocsQuery);
  const where: Prisma.PersonalTemplateWhereInput = {
    ...mine(req),
    spoc: spocWhere,
    ...((q.from || q.to) && {
      updatedAt: {
        ...(q.from && { gte: istDay(q.from) }),
        ...(q.to && { lt: new Date(istDay(q.to).getTime() + 86_400_000) }),
      },
    }),
  };
  const [rows, all] = await Promise.all([
    prisma.personalTemplate.findMany({
      where,
      orderBy: { updatedAt: "desc" },
      take: LIMIT,
      select: {
        id: true, spocId: true, clientId: true, category: true, model: true, angle: true, flags: true, auto: true,
        firstSubject: true, stages: true, costUsd: true, createdAt: true, updatedAt: true,
        createdBy: { select: { id: true, firstName: true, lastName: true } },
        spoc: {
          select: {
            firstName: true, lastName: true, designation: true, email: true, phone: true, phone2: true,
            handler: { select: { firstName: true, lastName: true } },
          },
        },
        client: { select: { name: true, company: { select: { industry: { select: { label: true } } } } } },
      },
    }),
    prisma.personalTemplate.aggregate({ where, _count: { _all: true }, _sum: { costUsd: true } }),
  ]);

  // assigned: a First Contact mail to this SPOC with the template's first subject
  const used = rows.length
    ? await prisma.campaignRecipient.findMany({
        where: { spocId: { in: [...new Set(rows.map((r) => r.spocId))] }, stage: "FRESH", subject: { not: null } },
        select: { spocId: true, subject: true, campaign: { select: { id: true, name: true } } },
      })
    : [];
  const bySpoc = new Map<string, typeof used>();
  for (const u of used) bySpoc.set(u.spocId, [...(bySpoc.get(u.spocId) ?? []), u]);

  res.json({
    success: true,
    data: {
      rows: rows.map((r) => {
        const first = norm(r.firstSubject);
        const hit = first ? bySpoc.get(r.spocId)?.find((u) => norm(u.subject) === first) : undefined;
        return {
          id: r.id,
          spocId: r.spocId,
          clientId: r.clientId,
          category: r.category,
          spocName: fullName(r.spoc),
          designation: r.spoc.designation,
          spocBy: fullName(r.spoc.handler),
          clientName: r.client.name,
          industry: r.client.company?.industry?.label ?? null,
          email: r.spoc.email,
          mobile1: r.spoc.phone,
          mobile2: r.spoc.phone2,
          firstSubject: r.firstSubject,
          stageCount: stagesOf(r.stages).length,
          model: r.model,
          angle: r.angle,
          flags: r.flags,
          auto: r.auto,
          costUsd: Number(r.costUsd),
          createdBy: fullName(r.createdBy),
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
          assigned: hit ? { id: hit.campaign.id, name: hit.campaign.name } : null,
        };
      }),
      total: all._count._all,
      limit: LIMIT,
      costUsd: Number(all._sum.costUsd ?? 0),
      canSeeAll: isWide(req),
      isAdmin: isAdmin(req),
    },
  });
};

// ── GET /campaigns/saved-templates/:id — the mails themselves (the 📄 viewer)
export const getPersonalTemplate = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const t = await prisma.personalTemplate.findFirst({
    where: { id, ...mine(req), spoc: await spocScopeWhere(req.user, req.scope!) },
    select: {
      id: true, category: true, model: true, angle: true, flags: true, auto: true, stages: true,
      createdAt: true, updatedAt: true,
      spoc: { select: { firstName: true, lastName: true, email: true } },
      client: { select: { name: true } },
    },
  });
  if (!t) throw notFound("Saved template");
  res.json({
    success: true,
    data: {
      ...t,
      spocName: fullName(t.spoc),
      clientName: t.client.name,
      email: t.spoc.email,
      stages: stagesOf(t.stages),
      /** "Regenerate this mail": KaaS sets only, as in CASPA */
      canRegenerate: t.category === "KaaS" && kaasMailsOn(),
    },
  });
};

// ── POST /campaigns/saved-templates/:id/regenerate { stage, model } — that one mail again; the others stay as they are
export const regeneratePersonalTemplate = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const { stage, model = PTPL_DEFAULT_MODEL } = req.validatedBody as z.infer<typeof personalTemplateRegenBody>;
  const where = { id, ...mine(req), spoc: await spocScopeWhere(req.user, req.scope!) };
  const t = await prisma.personalTemplate.findFirst({ where, select: { category: true, spocId: true, stages: true } });
  if (!t) throw notFound("Saved template");
  if (t.category !== "KaaS") throw ApiError(400, "Only KaaS mails can be written again one by one", "KAAS_ONLY");
  if (!kaasMailsOn()) throw ApiError(409, KAAS_OFF, "KAAS_OFF");
  if (!PTPL_MODELS[model]) throw ApiError(400, "Unknown model", "BAD_MODEL");
  const apiKey = await userClaudeKey(req.user.id);
  if (!apiKey) throw ApiError(400, "Add your own Claude key first (🔑 My Claude key) — mails are written with each person's own key", "NO_KEY");
  const stages = stagesOf(t.stages).map((s) => ({ stage: s.stage as StageKey, subject: s.subject ?? "", body: s.body }));
  if (!stages.some((s) => s.stage === stage)) throw ApiError(400, "This set has no such mail", "NO_STAGE");

  const r = await rewriteKaasMail({ tenantId: req.user.tenantId, spocId: t.spocId, apiKey, model, stage, stages }).catch((e: unknown) => {
    if (e instanceof PersonalMailError) throw ApiError(e.code === "key_refused" ? 400 : 502, `Could not rewrite this mail: ${e.message}`, "REWRITE_FAILED");
    throw e;
  });
  // it took a while: put the new mail into the set as it is now, not as it was
  const saved = await prisma.$transaction(async (tx) => {
    const now = await tx.personalTemplate.findFirst({ where, select: { stages: true, flags: true } });
    if (!now) throw notFound("Saved template");
    return tx.personalTemplate.update({
      where: { id },
      data: {
        stages: stagesOf(now.stages).map((s) => (s.stage === stage ? r.stage : s)) as unknown as Prisma.InputJsonValue,
        ...(stage === "FRESH" && { firstSubject: r.stage.subject }),
        flags: [...now.flags.filter((f) => !f.startsWith(`Check: Email ${STAGES.indexOf(stage) + 1}:`)), ...r.flags],
        costUsd: { increment: r.costUsd },
      },
      select: { flags: true },
    });
  });
  res.json({ success: true, data: { ...r.stage, flags: saved.flags, costUsd: r.costUsd } });
};

// ── POST /campaigns/saved-templates/delete  { ids } — my own; a super admin: anyone's
export const deletePersonalTemplates = async (req: Request, res: Response) => {
  const { ids } = req.validatedBody as z.infer<typeof personalTemplateIdsBody>;
  const r = await prisma.personalTemplate.deleteMany({
    where: { id: { in: ids }, ...(!isAdmin(req) && { createdById: req.user.id }), spoc: await spocScopeWhere(req.user, req.scope!) },
  });
  res.json({ success: true, data: { deleted: r.count } });
};

// ── POST /campaigns/saved-templates/clear — every one of mine (CASPA: every one the user may see)
export const clearPersonalTemplates = async (req: Request, res: Response) => {
  const r = await prisma.personalTemplate.deleteMany({ where: { createdById: req.user.id } });
  res.json({ success: true, data: { deleted: r.count } });
};

// ── GET /campaigns/saved-templates/backup — super admins: every saved template, as JSON
export const backupPersonalTemplates = async (req: Request, res: Response) => {
  if (!isAdmin(req)) throw ApiError(403, "Only super admins can back up saved templates", "ADMINS_ONLY");
  const rows = await prisma.personalTemplate.findMany({
    orderBy: { createdAt: "asc" },
    include: {
      spoc: { select: { firstName: true, lastName: true, email: true, legacyCaspaId: true } },
      client: { select: { name: true, legacyCaspaId: true } },
      createdBy: { select: { firstName: true, lastName: true } },
    },
  });
  res.json({ success: true, data: { exportedAt: new Date(), count: rows.length, rows } });
};

// ── POST /campaigns/saved-templates/purge { before } — super admins: back up, then delete the old ones
export const purgePersonalTemplates = async (req: Request, res: Response) => {
  if (!isAdmin(req)) throw ApiError(403, "Only super admins can delete old templates", "ADMINS_ONLY");
  const { before } = req.validatedBody as z.infer<typeof personalTemplatePurgeBody>;
  const where: Prisma.PersonalTemplateWhereInput = { updatedAt: { lt: istDay(before) } };
  const result = await prisma.$transaction(
    async (tx) => {
      const old = await tx.personalTemplate.findMany({ where });
      if (!old.length) return { deleted: 0, backedUp: 0 };
      const copied = await tx.personalTemplateBackup.createMany({
        data: old.map((t) => ({
          tenantId: req.user.tenantId,
          templateId: t.id,
          data: JSON.parse(JSON.stringify(t)) as Prisma.InputJsonValue,
          backedUpById: req.user.id,
        })),
      });
      // CASPA: "Backup has n of m old templates - nothing was deleted"
      if (copied.count < old.length)
        throw ApiError(500, `Backup has ${copied.count} of ${old.length} old templates — nothing was deleted`, "BACKUP_SHORT");
      const del = await tx.personalTemplate.deleteMany({ where: { id: { in: old.map((t) => t.id) } } });
      return { deleted: del.count, backedUp: copied.count };
    },
    { timeout: 60_000 },
  );
  const backupRows = await prisma.personalTemplateBackup.count();
  res.json({ success: true, data: { ...result, before, backupRows } });
};
