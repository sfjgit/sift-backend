// CASPA ✅ Campaign Approvals — view_spoc_csr_dashboard.php b2ispoc_handleCampApproval (?api=camp_approval) and its
// helpers (b2ispoc_apprAdvance / CatchUp / CloseIfDone / Chain4 / SalesRows / EarlyLevel / Urgent).
//
// An e-mail campaign submitted for approval goes through four levels, SPOC by SPOC (see CampaignApproval in the
// schema): L1 the creator's approver → L2 the sales people of each SPOC's client (their own clients only; CSR) →
// L3 the service line's approver → L4 the final approver. Every decision needs a comment — one for the ticked SPOCs
// and one for the un-ticked (rejected) ones. L3 / L4 may restore SPOCs rejected at an earlier level, and may act on
// SPOCs that already reached them while others are still at an earlier level. A level passes by itself when its
// approver is the creator, has none, or (L1 / L3) is deactivated. n8n is handed only approved SPOCs
// (svcCampaign.controller audience).
//
// sift differences: who approves whom is a table an admin edits (CampaignApprovalChain / Line), not user ids in the
// code; comments are rows (CampaignApprovalDecision), not lines appended to remarks; the WhatsApp bridge CASPA fires on
// submit is waemBridge (services/waEmailBridge.service, G9); campaigns decided in CASPA are imported as read-only history.

import { Request, Response } from "express";
import { CampaignApproval, Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { ApiError, notFound } from "@/utils/httpError";
import { audienceWhere } from "@/controller/campaign.controller";
import { SEGMENTS, segmentWhere } from "@/controller/spoc.controller";
import { waemBridge } from "@/services/waEmailBridge.service";

type Appr = CampaignApproval;
type Lvl = 1 | 2 | 3 | 4;
const LEVELS: Lvl[] = [1, 2, 3, 4];
const URGENT_HOURS = 24;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const lvStatus = (r: Appr, n: number) => (r as unknown as Record<string, string>)[`l${n}Status`] ?? "";
const lvUser = (r: Appr, n: number) => ((r as unknown as Record<string, string | null>)[`l${n}UserId`] ?? null) as string | null;
/** the level now waiting (1–4); 0 = not pending */
export const stageOf = (r: Appr) => {
  if (r.status !== "pending") return 0;
  for (const n of LEVELS) if (lvStatus(r, n) === "pending") return n;
  return 0;
};
const P = (n: number) => `pending_approval${n}`;
const nextOf = (n: number) => (n < 4 ? P(n + 1) : "approved");

async function isActive(userId: string | null) {
  if (!userId) return false;
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { isActive: true } });
  return !!u?.isActive;
}

/** L1 / L3 / L4 approvers and the sales-level switch for a creator and service line (CASPA b2ispoc_apprChain4) */
export async function chainFor(tenantId: string, creatorId: string, serviceLine: string) {
  const [chains, line] = await Promise.all([
    prisma.campaignApprovalChain.findMany({ where: { tenantId } }),
    prisma.campaignApprovalLine.findFirst({ where: { tenantId, serviceLine } }),
  ]);
  const own = chains.find((c) => c.creatorId === creatorId) ?? chains.find((c) => c.creatorId === null);
  let l4 = own?.l4UserId ?? null;
  if (!l4) {
    // nothing configured yet: the longest-standing active super admin signs off
    const sa = await prisma.user.findFirst({
      where: { tenantId, isSuperAdmin: true, isActive: true },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    l4 = sa?.id ?? null;
  }
  return { l1: own?.l1UserId ?? null, l3: line?.l3UserId ?? null, l4, salesLevel: line?.salesLevel ?? false };
}

/** BG16: the BU chain a campaign follows — every SPOC on one business unit that has its own rule (CASPA: B2G) */
export async function buRuleFor(tenantId: string, spocIds: string[]) {
  if (!spocIds.length) return null;
  const rules = await prisma.campaignApprovalBuRule.findMany({ where: { tenantId } });
  if (!rules.length) return null;
  const bus = await prisma.$queryRaw<{ code: string | null }[]>`
    SELECT DISTINCT b.code FROM "ClientSpoc" s LEFT JOIN "BusinessUnit" b ON b.id = s."businessUnitId" WHERE s.id = ANY(${spocIds})`;
  const code = bus.length === 1 ? bus[0]?.code : null;
  return code ? (rules.find((r) => r.businessUnit === code) ?? null) : null;
}

/** BG17: only the rule's creators start that BU's campaigns (CASPA $B2G_APPR_CREATORS; empty = anyone) */
export async function assertBuCreator(tenantId: string, spocIds: string[], creatorId: string) {
  const rule = await buRuleFor(tenantId, spocIds);
  if (rule && rule.creatorIds.length && !rule.creatorIds.includes(creatorId)) {
    const us = await prisma.user.findMany({ where: { id: { in: rule.creatorIds } }, select: { firstName: true, lastName: true } });
    const who = us.map((u) => [u.firstName, u.lastName].filter(Boolean).join(" ")).join(", ");
    throw ApiError(403, `Only ${who || "the listed creators"} start ${rule.businessUnit} campaigns — you can approve or reject them.`, "NOT_A_CREATOR");
  }
  return rule;
}

/** BG18 — CASPA $B2G_APPR_ESCALATE_MINUTES: an approver idle that long is passed over (never the last level) */
async function passOver(tenantId: string) {
  const rules = await prisma.campaignApprovalBuRule.findMany({ where: { tenantId, escalateMinutes: { gt: 0 } } });
  if (!rules.length) return;
  const rows = await prisma.campaignApproval.findMany({
    where: { tenantId, status: "pending", imported: false, businessUnit: { in: rules.map((r) => r.businessUnit) } },
  });
  for (const r of rows) {
    const mins = rules.find((x) => x.businessUnit === r.businessUnit)!.escalateMinutes;
    const n = stageOf(r);
    if (!n || n >= 4) continue;
    // level n began when the level before it was decided (or when it was submitted)
    const began = [r.submittedAt, r.l1At, r.l2At, r.l3At].slice(0, n).filter((d): d is Date => !!d).reduce((a, b) => (b > a ? b : a));
    if (Date.now() - began.getTime() < mins * 60_000) continue;
    const u = lvUser(r, n);
    const who = u ? await userName(u) : "nobody assigned";
    const c = `Passed over: ${who} did not act within ${mins} minutes`;
    const ids = (await prisma.campaignApprovalSpoc.findMany({ where: { approvalId: r.id, status: P(n) }, select: { spocId: true } })).map((x) => x.spocId);
    const now = new Date();
    await prisma.$transaction([
      ...(ids.length
        ? [prisma.campaignApprovalDecision.create({ data: { approvalId: r.id, level: n, action: "passed", userId: null, userName: "System", comment: c, spocIds: ids, at: now } })]
        : []),
      prisma.campaignApprovalSpoc.updateMany({ where: { approvalId: r.id, status: P(n) }, data: { status: P(n + 1) } }),
      prisma.campaignApproval.updateMany({
        where: { id: r.id, status: "pending", [`l${n}Status`]: "pending" },
        data: { [`l${n}Status`]: "passed", [`l${n}At`]: now, [`l${n}Note`]: c.slice(0, 500), [`l${n + 1}Status`]: "pending" },
      }),
    ]);
    await advance(r.id);
  }
}

/** SPOCs waiting at level 2 → their client's active sales people */
async function salesRows(approvalId: string): Promise<Map<string, string[]>> {
  const rows = await prisma.$queryRaw<{ spoc_id: string; sales: string[] | null }[]>`
    SELECT cas."spocId" spoc_id,
      array_remove(array_agg(DISTINCT a."userId") FILTER (WHERE u."isActive"), NULL) sales
    FROM "CampaignApprovalSpoc" cas
    JOIN "ClientSpoc" s ON s.id = cas."spocId"
    LEFT JOIN "ClientAssignment" a ON a."clientId" = s."clientId" AND a.role = 'SALES' AND a."endedAt" IS NULL
    LEFT JOIN "User" u ON u.id = a."userId"
    WHERE cas."approvalId" = ${approvalId} AND cas.status = 'pending_approval2'
    GROUP BY 1`;
  return new Map(rows.map((r) => [r.spoc_id, r.sales ?? []]));
}

async function move(approvalId: string, from: string[], ids: string[] | null, to: string) {
  if (ids && !ids.length) return 0;
  const r = await prisma.campaignApprovalSpoc.updateMany({
    where: { approvalId, status: { in: from }, ...(ids && { spocId: { in: ids } }) },
    data: { status: to },
  });
  return r.count;
}

async function counts(approvalId: string) {
  const g = await prisma.campaignApprovalSpoc.groupBy({ by: ["status"], where: { approvalId }, _count: { _all: true } });
  const by = Object.fromEntries(g.map((x) => [x.status, x._count._all]));
  const total = g.reduce((a, x) => a + x._count._all, 0);
  const pending = g.filter((x) => x.status.startsWith("pending")).reduce((a, x) => a + x._count._all, 0);
  return { by, total, pending, approved: by.approved ?? 0, alive: pending + (by.approved ?? 0) };
}

/** pending campaign with nothing pending any more → closed: approved if any SPOC is approved, else rejected */
async function closeIfDone(id: string) {
  const r = await prisma.campaignApproval.findUnique({ where: { id } });
  if (!r || r.status !== "pending") return false;
  const c = await counts(id);
  if (!c.total || c.pending > 0) return false;
  const st = c.approved > 0 ? "approved" : "rejected";
  const n = stageOf(r);
  const now = new Date();
  const data: Record<string, unknown> = { status: st };
  for (let k = Math.max(1, n); k <= 4; k++) {
    if (k === n) {
      data[`l${k}Status`] = st;
      if (!(r as unknown as Record<string, unknown>)[`l${k}At`]) data[`l${k}At`] = now;
    } else if (["waiting", "pending", ""].includes(lvStatus(r, k))) data[`l${k}Status`] = "skipped";
  }
  await prisma.campaignApproval.updateMany({ where: { id, status: "pending" }, data });
  return true;
}

/** move a campaign on as far as it goes without a person (CASPA b2ispoc_apprAdvance) */
export async function advance(id: string) {
  for (let guard = 0; guard < 10; guard++) {
    const r = await prisma.campaignApproval.findUnique({ where: { id } });
    if (!r || r.status !== "pending" || r.imported) return;
    const now = new Date();
    const n = stageOf(r);
    const c = await counts(id);
    if (c.total > 0 && c.alive === 0) {
      await prisma.campaignApproval.update({
        where: { id },
        data: { status: "rejected", ...(n && { [`l${n}Status`]: "rejected", [`l${n}At`]: now }) },
      });
      return;
    }
    if (n === 0) return;
    if (r.oneLevel && n >= 2) {
      await move(id, [P(2), P(3), P(4)], null, "approved");
      await prisma.campaignApproval.update({
        where: { id },
        data: { l2Status: "skipped", l3Status: "skipped", l4Status: "skipped", l2At: now, l3At: now, l4At: now, status: "approved" },
      });
      return;
    }
    if (await closeIfDone(id)) return;
    if (n === 2 && !r.businessUnit) {
      const line = await prisma.campaignApprovalLine.findFirst({ where: { tenantId: r.tenantId, serviceLine: r.serviceLine } });
      if (!line?.salesLevel) {
        await move(id, [P(2)], null, P(3));
        await prisma.campaignApproval.update({ where: { id }, data: { l2Status: "skipped", l2At: now, l3Status: "pending" } });
        continue;
      }
      const skipU = [r.createdById, r.l1UserId].filter(Boolean) as string[];
      const auto: string[] = [];
      let left = 0;
      for (const [sid, sales] of await salesRows(id)) {
        if (!sales.length || sales.some((u) => skipU.includes(u))) auto.push(sid);
        else left++;
      }
      await move(id, [P(2)], auto, P(3));
      if (left > 0) return; // still waiting for a sales person
      const decided = await prisma.campaignApprovalDecision.count({ where: { approvalId: id, level: 2 } });
      await prisma.campaignApproval.update({
        where: { id },
        data: { l2Status: decided ? "approved" : "skipped", l2At: r.l2At ?? now, l3Status: "pending" },
      });
      continue;
    }
    const u = lvUser(r, n);
    if (n >= 3 && u && u !== r.createdById) {
      // everything at this level was decided early, SPOC by SPOC → the level is done
      const waiting = c.by[P(n)] ?? 0;
      const decided = await prisma.campaignApprovalDecision.count({ where: { approvalId: id, level: n } });
      if (!waiting && decided) {
        const at = (r as unknown as Record<string, Date | null>)[`l${n}At`] ?? now;
        await prisma.campaignApproval.update({
          where: { id },
          data: n === 3 ? { l3Status: "approved", l3At: at, l4Status: "pending" } : { l4Status: "approved", l4At: at, status: "approved" },
        });
        continue;
      }
    }
    const gone = n < 4 && !!u && !(await isActive(u)); // deactivated L1 / L3 → skipped (L4 never)
    if (u && u !== r.createdById && !gone) return; // waiting for that approver
    await move(id, [P(n)], null, nextOf(n));
    const st = u && !gone ? "approved" : "skipped";
    await prisma.campaignApproval.update({
      where: { id },
      data: n < 4 ? { [`l${n}Status`]: st, [`l${n}At`]: now, [`l${n + 1}Status`]: "pending" } : { l4Status: st, l4At: now, status: "approved" },
    });
  }
}

/** SPOC states left behind at a level already decided move up to where the campaign is (CASPA b2ispoc_apprCatchUp) */
async function catchUp(r: Appr) {
  if (r.status !== "pending" || r.imported) return;
  const stage = stageOf(r);
  if (stage < 2) return;
  const done = (k: number) => ["approved", "skipped"].includes(lvStatus(r, k));
  if (done(1)) await move(r.id, [P(1)], null, P(2));
  if (stage >= 3 && done(2)) {
    if (r.l2Status === "skipped" || r.businessUnit) await move(r.id, [P(2)], null, P(3));
    else {
      const skipU = [r.createdById, r.l1UserId].filter(Boolean) as string[];
      const auto = [...(await salesRows(r.id))].filter(([, s]) => !s.length || s.some((u) => skipU.includes(u))).map(([k]) => k);
      await move(r.id, [P(2)], auto, P(3));
    }
  }
  if (stage >= 4 && done(3)) await move(r.id, [P(3)], null, P(4));
}

/** level 3 / 4 the user may act on ahead of the campaign (SPOCs already passed up to them); 0 = none */
async function earlyLevel(r: Appr, uid: string) {
  if (r.status !== "pending") return 0;
  const stage = stageOf(r);
  if (stage < 2) return 0;
  for (const n of [3, 4]) {
    if (stage >= n || lvUser(r, n) !== uid) continue;
    if (await prisma.campaignApprovalSpoc.count({ where: { approvalId: r.id, status: P(n) } })) return n;
  }
  return 0;
}

const userName = async (id: string) => {
  const u = await prisma.user.findUnique({ where: { id }, select: { firstName: true, lastName: true } });
  return u ? [u.firstName, u.lastName].filter(Boolean).join(" ") : "User";
};
const isAdmin = (req: Request) => req.user.isSuperAdmin || !!req.permissions?.["outreach.manage"];

// ── POST /campaign-approvals/submit  {campaignId, oneLevel?}
export const approvalSubmitBody = z.object({ campaignId: z.string().uuid(), oneLevel: z.boolean().optional() });

export const submitApproval = async (req: Request, res: Response) => {
  const { campaignId, oneLevel } = req.validatedBody as z.infer<typeof approvalSubmitBody>;
  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { id: true, channel: true, audience: true, createdById: true, skipAlreadyCampaigned: true, approval: { select: { id: true } } },
  });
  if (!campaign) throw notFound("Campaign");
  if (campaign.channel !== "EMAIL") throw ApiError(400, "Only e-mail campaigns go through these approvals", "EMAIL_ONLY");
  if (campaign.createdById !== req.user.id && !isAdmin(req)) throw ApiError(403, "Only its creator can submit this campaign", "NOT_CREATOR");
  if (campaign.approval) {
    res.json({ success: true, data: await approvalSummary(campaign.approval.id) });
    return;
  }

  // the SPOCs: the recipients already picked (Create & Assign), else the campaign's audience filter, fixed now
  let spocIds = (
    await prisma.campaignRecipient.findMany({ where: { campaignId }, select: { spocId: true }, distinct: ["spocId"] })
  ).map((r) => r.spocId);
  if (!spocIds.length) {
    let already: string[] = [];
    if (campaign.skipAlreadyCampaigned) {
      already = (
        await prisma.campaignRecipient.findMany({
          where: { campaign: { createdById: campaign.createdById, id: { not: campaignId } }, status: { not: "PENDING" } },
          select: { spocId: true },
          distinct: ["spocId"],
          take: 20000,
        })
      ).map((r) => r.spocId);
    }
    const spocs = await prisma.clientSpoc.findMany({
      where: { AND: [audienceWhere(campaign.audience as Record<string, unknown>, "EMAIL"), ...(already.length ? [{ id: { notIn: already } }] : [])] },
      select: { id: true, clientId: true, email: true, phone: true },
      take: 5000,
    });
    if (!spocs.length) throw ApiError(400, "This campaign has no SPOCs to approve", "NO_SPOCS");
    await prisma.campaignRecipient.createMany({
      data: spocs.map((s) => ({ campaignId, spocId: s.id, clientId: s.clientId, stage: "FRESH" as const, email: s.email, phone: s.phone, status: "PENDING" as const })),
      skipDuplicates: true,
    });
    spocIds = spocs.map((s) => s.id);
  }

  // service line: the one most of its SPOCs are on
  const sl = await prisma.$queryRaw<{ code: string | null; n: bigint }[]>`
    SELECT l.code, count(*) n FROM "ClientSpoc" s LEFT JOIN "ServiceLine" l ON l.id = s."serviceLineId"
    WHERE s.id = ANY(${spocIds}) GROUP BY 1 ORDER BY 2 DESC LIMIT 1`;
  // OEM is KaaS family (user, 21 Dec 2026), so it goes to the KaaS approval line
  const code = sl[0]?.code;
  const serviceLine = code === "KAAS" || code === "OEM" ? "KaaS" : code === "TAAS" ? "TaaS" : "CSR";
  const meta = ((campaign.audience as { caspa?: { category?: string } } | null)?.caspa ?? {}) as { category?: string };

  await assertBuCreator(req.user.tenantId, spocIds, campaign.createdById); // BG17
  const id = await createApproval(req.user.tenantId, campaignId, spocIds, serviceLine, meta.category ?? null, campaign.createdById, !!oneLevel);
  res.status(201).json({ success: true, data: await approvalSummary(id) });
};

/** Open the 4-level approval for a campaign whose SPOCs are already fixed (Submit above, and Create & Assign / E4). */
export async function createApproval(
  tenantId: string,
  campaignId: string,
  spocIds: string[],
  serviceLine: string,
  category: string | null,
  createdById: string,
  oneLevel: boolean,
) {
  let ch = await chainFor(tenantId, createdById, serviceLine);
  // BG16: a BU with its own chain (B2G): L1 the creator's peer, L2 a fixed manager, L3 sales head, L4 final
  const rule = await buRuleFor(tenantId, spocIds);
  if (rule) {
    const peers = (rule.peers ?? {}) as Record<string, string>;
    ch = { l1: peers[createdById] ?? null, l3: rule.l3UserId, l4: rule.l4UserId ?? ch.l4, salesLevel: false };
  }
  const l1s = !ch.l1 ? "skipped" : ch.l1 === createdById ? "approved" : "pending";
  const now = new Date();
  const a = await prisma.$transaction(async (tx) => {
    const a = await tx.campaignApproval.create({
      data: {
        tenantId,
        campaignId,
        serviceLine,
        category,
        createdById,
        oneLevel,
        spocCount: spocIds.length,
        l1UserId: ch.l1,
        l1Status: l1s,
        l1At: l1s === "approved" ? now : null,
        l2Status: l1s === "pending" ? "waiting" : "pending",
        l2UserId: oneLevel ? null : (rule?.l2UserId ?? null),
        businessUnit: rule?.businessUnit ?? null,
        l3UserId: oneLevel ? null : ch.l3,
        l3Status: "waiting",
        l4UserId: oneLevel ? null : ch.l4,
        l4Status: "waiting",
      },
    });
    await tx.campaignApprovalSpoc.createMany({
      data: spocIds.map((spocId) => ({ approvalId: a.id, spocId, status: l1s === "pending" ? P(1) : P(2) })),
    });
    return a;
  });
  await advance(a.id);
  // CASPA waem_bridge: the WhatsApp campaign made from this e-mail campaign (one level: Siva or Harshida). Never fails this.
  const wa = await waemBridge({ tenantId, emailCampaignId: campaignId, spocIds, serviceLine, createdById });
  if ("skipped" in wa) console.info(`waemBridge ${campaignId}: ${wa.skipped}`);
  return a.id;
}

async function approvalSummary(id: string) {
  const r = await prisma.campaignApproval.findUniqueOrThrow({ where: { id } });
  const ids = [r.l1UserId, r.l2UserId, r.l3UserId, r.l4UserId].filter(Boolean) as string[];
  const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true } });
  const nm = (u: string | null) => {
    const x = users.find((y) => y.id === u);
    return x ? [x.firstName, x.lastName].filter(Boolean).join(" ") : null;
  };
  return {
    id: r.id,
    status: r.status,
    stage: stageOf(r),
    l1: nm(r.l1UserId),
    l1Status: r.l1Status,
    l2: r.businessUnit ? nm(r.l2UserId) : "sales person(s) of the clients",
    businessUnit: r.businessUnit,
    l2Status: r.l2Status,
    l3: nm(r.l3UserId),
    l3Status: r.l3Status,
    l4: nm(r.l4UserId),
    l4Status: r.l4Status,
  };
}

// ── POST /campaign-approvals/:id/approve | /reject  {spocIds?, note?, rejectNote?, restoreIds?, restoreNote?}
export const approvalDecideBody = z.object({
  spocIds: z.array(z.string().uuid()).max(20000).optional(),
  note: z.string().max(1000).optional(),
  rejectNote: z.string().max(1000).optional(),
  restoreIds: z.array(z.string().uuid()).max(20000).optional(),
  restoreNote: z.string().max(1000).optional(),
});
type DecideBody = z.infer<typeof approvalDecideBody>;

async function loadPending(id: string) {
  const r = await prisma.campaignApproval.findUnique({ where: { id } });
  if (!r) throw notFound("Approval");
  if (r.imported) throw ApiError(409, "Decided in CASPA — shown here as history only", "IMPORTED");
  if (r.status !== "pending") throw ApiError(409, "This campaign is no longer waiting for approval.", "NOT_PENDING");
  return r;
}

const decide = (act: "approve" | "reject") => async (req: Request, res: Response) => {
  const { id } = req.validatedParams as { id: string };
  const b = req.validatedBody as DecideBody;
  const uid = req.user.id;
  let r = await loadPending(id);
  await catchUp(r);
  r = await prisma.campaignApproval.findUniqueOrThrow({ where: { id } });

  let lvl = stageOf(r);
  let early = false;
  const salesL2 = (n: number) => n === 2 && !r.businessUnit; // level 2 decided by the clients' sales people
  const sales = salesL2(lvl) ? await salesRows(id) : new Map<string, string[]>();
  if (lvl >= 2 && lvl < 4) {
    const el = await earlyLevel(r, uid);
    if (el) {
      const mine = salesL2(lvl) ? [...sales.values()].some((s) => s.includes(uid)) : lvUser(r, lvl) === uid;
      if (!mine) {
        lvl = el;
        early = true;
      }
    }
  }
  const from = [P(lvl)];
  let scope: string[];
  if (salesL2(lvl)) {
    scope = [...sales].filter(([, s]) => s.includes(uid)).map(([k]) => k);
    if (!scope.length) throw ApiError(403, "Only the sales person of these clients can do this.", "NOT_YOUR_APPROVAL");
  } else {
    if (lvl === 0 || lvUser(r, lvl) !== uid) throw ApiError(403, "Only the pending approver can do this.", "NOT_YOUR_APPROVAL");
    scope = (await prisma.campaignApprovalSpoc.findMany({ where: { approvalId: id, status: { in: from } }, select: { spocId: true } })).map(
      (x) => x.spocId,
    );
  }
  if (!scope.length && (await closeIfDone(id))) {
    const r2 = await prisma.campaignApproval.findUniqueOrThrow({ where: { id } });
    res.json({ success: true, data: { status: r2.status, level: lvl, next: 0, closed: true, approved: 0, rejected: 0, restored: 0, l2Left: 0 } });
    return;
  }

  const note = (b.note ?? "").trim();
  const rnote = ((b.rejectNote ?? "").trim() || (act === "reject" ? note : "")).trim();
  const ids = b.spocIds ?? null;
  const okIds = act === "reject" ? [] : ids === null ? scope : scope.filter((s) => ids.includes(s));
  const noIds = act === "reject" ? scope : ids === null ? [] : scope.filter((s) => !ids.includes(s));
  let rsIds: string[] = [];
  const rsNote = (b.restoreNote ?? "").trim();
  if (act === "approve" && lvl >= 3 && b.restoreIds?.length) {
    const rej = await prisma.campaignApprovalSpoc.findMany({
      where: { approvalId: id, status: "rejected", spocId: { in: b.restoreIds } },
      select: { spocId: true },
    });
    rsIds = rej.map((x) => x.spocId);
  }
  if (rsIds.length && !rsNote) throw ApiError(400, "Write a comment saying why the restored SPOCs are approved again.", "COMMENT_REQUIRED");
  const approving = act === "approve" && (okIds.length > 0 || rsIds.length > 0);
  if (act === "approve" && okIds.length && !note) throw ApiError(400, "Write a comment for the SPOCs you approve.", "COMMENT_REQUIRED");
  if ((!approving || noIds.length) && !rnote)
    throw ApiError(
      400,
      approving ? "Write a comment for the SPOCs you un-ticked (they are rejected)." : "Write a comment saying why you reject.",
      "COMMENT_REQUIRED",
    );

  const now = new Date();
  const who = await userName(uid);
  const to = nextOf(lvl);
  {
    await move(id, from, okIds, to);
    await move(id, from, noIds, "rejected");
    await move(id, ["rejected"], rsIds, to);
    const dec = (action: string, spocIds: string[], comment: string) =>
      spocIds.length
        ? prisma.campaignApprovalDecision.create({ data: { approvalId: id, level: lvl, action, userId: uid, userName: who, comment, spocIds, at: now } })
        : null;
    if (approving && okIds.length) await dec("approved", okIds, note);
    if (rsIds.length) await dec("restored", rsIds, rsNote);
    if (noIds.length) await dec("rejected", noIds, rnote);
    let data: Prisma.CampaignApprovalUpdateInput;
    if (salesL2(lvl) || early) data = { [`l${lvl}At`]: now };
    else if (!approving) data = { [`l${lvl}Status`]: "rejected", [`l${lvl}At`]: now, [`l${lvl}Note`]: rnote.slice(0, 500), status: "rejected" };
    else if (lvl < 4) data = { [`l${lvl}Status`]: "approved", [`l${lvl}At`]: now, [`l${lvl}Note`]: (note || rsNote).slice(0, 500), [`l${lvl + 1}Status`]: "pending" };
    else data = { l4Status: "approved", l4At: now, l4Note: (note || rsNote).slice(0, 500), status: "approved" };
    const c = await counts(id);
    await prisma.campaignApproval.update({ where: { id }, data: { ...data, spocCount: c.alive } });
  }
  await advance(id);
  const r2 = await prisma.campaignApproval.findUniqueOrThrow({ where: { id } });
  const l2Left = salesL2(lvl) && stageOf(r2) === 2 ? (await salesRows(id)).size : 0;
  res.json({
    success: true,
    data: { status: r2.status, level: lvl, next: stageOf(r2), l2Left, approved: okIds.length, rejected: noIds.length, restored: rsIds.length },
  });
};
export const approveApproval = decide("approve");
export const rejectApproval = decide("reject");

// ── POST /campaign-approvals/:id/emergency  {note} — BG19, CASPA act=emergency (super admins only)
// The SPOCs waiting now are approved at this level and every level after it. Each of those levels gets
// "EMERGENCY approval: <note> - <who> did not approve". SPOCs already rejected stay rejected.
export const emergencyBody = z.object({ note: z.string().trim().min(5, "Write who did not approve and why it cannot wait.").max(500) });

export const emergencyApproval = async (req: Request, res: Response) => {
  if (!req.user.isSuperAdmin) throw ApiError(403, "Only a super admin can approve in an emergency.", "NOT_ALLOWED");
  const { id } = req.validatedParams as { id: string };
  const note = (req.validatedBody as z.infer<typeof emergencyBody>).note.replace(/\s+/g, " ");
  let r = await loadPending(id);
  await catchUp(r);
  r = await prisma.campaignApproval.findUniqueOrThrow({ where: { id } });
  const lvl = stageOf(r);
  if (!lvl) throw ApiError(409, "No level is waiting.", "NOT_PENDING");

  const from = LEVELS.filter((n) => n >= lvl).map(P);
  const ids = (await prisma.campaignApprovalSpoc.findMany({ where: { approvalId: id, status: { in: from } }, select: { spocId: true } })).map(
    (x) => x.spocId,
  );
  // who did not act, per level: the named approver, or at level 2 the sales people still holding SPOCs
  const sales = lvl <= 2 && !r.businessUnit ? await salesRows(id) : new Map<string, string[]>();
  const salesIds = [...new Set([...sales.values()].flat())];
  const people = [...new Set([...LEVELS.map((n) => lvUser(r, n)), ...salesIds].filter((x): x is string => !!x))];
  const users = await prisma.user.findMany({ where: { id: { in: people } }, select: { id: true, firstName: true, lastName: true } });
  const nm = (u: string) => {
    const x = users.find((y) => y.id === u);
    return x ? [x.firstName, x.lastName].filter(Boolean).join(" ") : "#" + u.slice(0, 8);
  };

  const now = new Date();
  const who = await userName(req.user.id);
  const data: Record<string, unknown> = { status: "approved" };
  const decisions: Prisma.CampaignApprovalDecisionCreateManyInput[] = [];
  for (const n of LEVELS) {
    if (n < lvl || !["pending", "waiting"].includes(lvStatus(r, n))) continue;
    const u = lvUser(r, n);
    const missing =
      n === 2 && !r.businessUnit ? (salesIds.length ? salesIds.map(nm).join(", ") : "nobody assigned") : u ? nm(u) : "nobody assigned";
    const c = `EMERGENCY approval: ${note} - ${missing} did not approve`.slice(0, 1000);
    if (ids.length) decisions.push({ approvalId: id, level: n, action: "approved", userId: req.user.id, userName: who, comment: c, spocIds: ids, at: now });
    Object.assign(data, { [`l${n}Status`]: "emergency", [`l${n}At`]: now, [`l${n}Note`]: c.slice(0, 500) });
  }
  const alive = (await counts(id)).alive; // moving waiting → approved leaves "alive" as it is
  // all or nothing: the decisions, the SPOCs and the campaign's levels
  await prisma.$transaction([
    prisma.campaignApprovalDecision.createMany({ data: decisions }),
    prisma.campaignApprovalSpoc.updateMany({ where: { approvalId: id, status: { in: from } }, data: { status: "approved" } }),
    prisma.campaignApproval.update({ where: { id }, data: { ...data, spocCount: alive } }),
  ]);
  res.json({ success: true, data: { status: "approved", level: lvl, approved: ids.length } });
};

// ── POST /campaign-approvals/:id/reslot  {date, time} — BG20, CASPA act=reslot
// Approved after its send time: a new date + time (IST) for the mail not yet sent. The final approver, the creator
// or a super admin sets it; it must be ahead, Monday to Friday.
export const reslotBody = z.object({ date: z.string().regex(DAY), time: z.string().regex(/^\d{2}:\d{2}$/) });

export const reslotApproval = async (req: Request, res: Response) => {
  const { id } = req.validatedParams as { id: string };
  const b = req.validatedBody as z.infer<typeof reslotBody>;
  const r = await prisma.campaignApproval.findUnique({ where: { id }, select: { status: true, createdById: true, l4UserId: true, campaignId: true } });
  if (!r) throw notFound("Approval");
  if (r.status !== "approved") throw ApiError(409, "Only an approved campaign gets a new send time here.", "NOT_APPROVED");
  if (!(req.user.isSuperAdmin || r.createdById === req.user.id || r.l4UserId === req.user.id))
    throw ApiError(403, "The final approver, the creator or a super admin sets the new send time.", "NOT_ALLOWED");
  const when = new Date(`${b.date}T${b.time}:00+05:30`);
  if (Number.isNaN(when.getTime()) || when.getTime() <= Date.now()) throw ApiError(400, "Choose a time that is still ahead.", "TIME_PASSED");
  const dow = new Date(`${b.date}T12:00:00Z`).getUTCDay();
  if (dow === 0 || dow === 6) throw ApiError(400, "Choose a weekday (Monday to Friday).", "WEEKEND");
  // the send time lives on the campaign (scheduledAt wins over CASPA's date + time in the audience)
  const c = await prisma.campaign.findUniqueOrThrow({ where: { id: r.campaignId }, select: { audience: true } });
  const aud = (c.audience ?? {}) as Record<string, unknown>;
  const caspa = aud.caspa as Record<string, unknown> | undefined;
  await prisma.campaign.update({
    where: { id: r.campaignId },
    data: {
      scheduledAt: when,
      ...(caspa && { audience: { ...aud, caspa: { ...caspa, date: b.date, time: `${b.time}:00` } } as Prisma.InputJsonValue }),
    },
  });
  res.json({ success: true, data: { date: b.date, time: b.time, at: when } });
};

// ── POST /campaign-approvals/:id/restore  {restoreIds, restoreNote} — level 3 / 4: approve again only the ticked rejected SPOCs
export const restoreApproval = async (req: Request, res: Response) => {
  const { id } = req.validatedParams as { id: string };
  const b = req.validatedBody as DecideBody;
  const r = await loadPending(id);
  const lvl = stageOf(r);
  if (lvl < 3 || lvUser(r, lvl) !== req.user.id)
    throw ApiError(403, "Only the level 3 / level 4 approver can restore rejected SPOCs, while the campaign waits for them.", "NOT_YOUR_APPROVAL");
  const rs = (
    await prisma.campaignApprovalSpoc.findMany({
      where: { approvalId: id, status: "rejected", spocId: { in: b.restoreIds ?? [] } },
      select: { spocId: true },
    })
  ).map((x) => x.spocId);
  if (!rs.length) throw ApiError(400, "Tick Restore on at least one rejected SPOC.", "NOTHING_TO_RESTORE");
  const note = (b.restoreNote ?? "").trim();
  if (!note) throw ApiError(400, "Write a comment saying why the restored SPOCs are approved again.", "COMMENT_REQUIRED");
  const to = nextOf(lvl);
  await move(id, ["rejected"], rs, to);
  await prisma.campaignApprovalDecision.create({
    data: { approvalId: id, level: lvl, action: "restored", userId: req.user.id, userName: await userName(req.user.id), comment: note, spocIds: rs },
  });
  const c = await counts(id);
  await prisma.campaignApproval.update({ where: { id }, data: { spocCount: c.alive } });
  res.json({ success: true, data: { restored: rs.length, level: lvl, to } });
};

// ── who is involved where ───────────────────────────────────────────────────────────────────────────────────────
/** approvals with SPOCs waiting at level 2 for one of my clients */
async function salesCamps(uid: string, tenantId: string) {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT cas."approvalId" id FROM "CampaignApprovalSpoc" cas
    JOIN "CampaignApproval" ca ON ca.id = cas."approvalId" AND ca."tenantId" = ${tenantId} AND ca."businessUnit" IS NULL
    JOIN "ClientSpoc" s ON s.id = cas."spocId"
    JOIN "ClientAssignment" a ON a."clientId" = s."clientId" AND a.role = 'SALES' AND a."endedAt" IS NULL AND a."userId" = ${uid}
    WHERE cas.status = 'pending_approval2' LIMIT 500`;
  return rows.map((r) => r.id);
}
/** approvals I take part in beyond the fixed levels: sales person now, or decided something */
async function myCamps(uid: string, tenantId: string) {
  const dec = await prisma.campaignApprovalDecision.findMany({ where: { userId: uid }, select: { approvalId: true }, distinct: ["approvalId"] });
  return [...new Set([...(await salesCamps(uid, tenantId)), ...dec.map((d) => d.approvalId)])];
}
async function l3Lines(tenantId: string) {
  return prisma.campaignApprovalLine.findMany({ where: { tenantId, l3UserId: { not: null } }, select: { serviceLine: true, l3UserId: true } });
}
async function isL4(uid: string, tenantId: string) {
  return !!(await prisma.campaignApprovalChain.count({ where: { tenantId, l4UserId: uid } }));
}

/** "waiting for me": the pending approval ids */
async function mineIds(uid: string, tenantId: string) {
  const sc = await salesCamps(uid, tenantId);
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT a.id FROM "CampaignApproval" a
    WHERE a."tenantId" = ${tenantId} AND a.status = 'pending' AND a.imported = false AND (
      (a."l1UserId" = ${uid} AND a."l1Status" = 'pending')
      OR (a."l2UserId" = ${uid} AND a."l2Status" = 'pending')
      OR (a."l3UserId" = ${uid} AND a."l3Status" = 'pending')
      OR (a."l4UserId" = ${uid} AND a."l4Status" = 'pending')
      OR (a."l2Status" = 'pending' AND a.id = ANY(${sc}))
      OR (a."l3UserId" = ${uid} AND a."l2Status" = 'pending'
          AND EXISTS (SELECT 1 FROM "CampaignApprovalSpoc" x WHERE x."approvalId" = a.id AND x.status = 'pending_approval3'))
      OR (a."l4UserId" = ${uid} AND a."l4Status" = 'waiting'
          AND EXISTS (SELECT 1 FROM "CampaignApprovalSpoc" x WHERE x."approvalId" = a.id AND x.status = 'pending_approval4')))`;
  return rows.map((r) => r.id);
}

/** send time: the campaign's schedule, else CASPA's campaign_date + time (IST) */
const sendAt = (c: { scheduledAt: Date | null; audience: unknown }) => {
  if (c.scheduledAt) return c.scheduledAt;
  const m = (c.audience as { caspa?: { date?: string; time?: string } } | null)?.caspa;
  return m?.date ? new Date(`${m.date}T${(m.time || "00:00:00").slice(0, 8)}+05:30`) : null;
};
const istDay = (d: Date | null) => (d ? new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10) : "");
const IST = 5.5 * 3600_000;
/** BG20 — CASPA b2ispoc_apprSlotCheck: the same time of day on the next weekday at least 10 minutes ahead (IST) */
function nextSlot(at: Date) {
  const tod = new Date(at.getTime() + IST).toISOString().slice(11, 16);
  const today = new Date(Date.now() + IST).toISOString().slice(0, 10);
  for (let i = 0; i < 10; i++) {
    const day = new Date(Date.parse(`${today}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
    const cand = new Date(`${day}T${tod}:00+05:30`);
    const dow = new Date(`${day}T12:00:00Z`).getUTCDay(); // 0 Sun … 6 Sat
    if (dow >= 1 && dow <= 5 && cand.getTime() > Date.now() + 600_000) return { date: day, time: tod };
  }
  return null;
}

// ── GET /campaign-approvals/count — campaigns waiting for me
export const approvalCount = async (req: Request, res: Response) => {
  await passOver(req.user.tenantId);
  res.json({ success: true, data: { mine: (await mineIds(req.user.id, req.user.tenantId)).length } });
};

// ── GET /campaign-approvals/urgent — CSR campaigns waiting for me that send within 24 h (or are overdue)
export const approvalUrgent = async (req: Request, res: Response) => {
  const ids = await mineIds(req.user.id, req.user.tenantId);
  const rows = await prisma.campaignApproval.findMany({
    where: { id: { in: ids }, serviceLine: "CSR" },
    select: { id: true, campaign: { select: { name: true, campaignNo: true, scheduledAt: true, audience: true } }, l1Status: true, l2Status: true, l3Status: true, l4Status: true, status: true },
  });
  const limit = Date.now() + URGENT_HOURS * 3600_000;
  const camps = rows
    .map((r) => ({ id: r.id, name: r.campaign.campaignNo ?? r.campaign.name, sendAt: sendAt(r.campaign), level: stageOf(r as unknown as Appr) }))
    .filter((x) => x.sendAt && x.sendAt.getTime() <= limit)
    .sort((a, b) => a.sendAt!.getTime() - b.sendAt!.getTime());
  res.json({ success: true, data: { n: camps.length, hours: URGENT_HOURS, camps } });
};

// ── GET /campaign-approvals
export const approvalListQuery = z.object({
  view: z.enum(["mine", "created", "all"]).default("mine"),
  status: z.enum(["any", "pending", "approved", "rejected", "restored"]).default("pending"),
  from: z.string().regex(DAY).optional(),
  to: z.string().regex(DAY).optional(),
  sl: z.enum(["CSR", "KaaS", "TaaS"]).optional(),
  // BG16: CASPA's B2G page lists B2G campaigns only
  bu: z.enum(["B2G"]).optional(),
});
type ListQ = z.infer<typeof approvalListQuery>;

export const listApprovals = async (req: Request, res: Response) => {
  const q = req.validatedQuery as ListQ;
  const uid = req.user.id;
  const tenantId = req.user.tenantId;
  const admin = isAdmin(req);
  await passOver(tenantId);
  const [lines, l4, mine, my] = await Promise.all([l3Lines(tenantId), isL4(uid, tenantId), mineIds(uid, tenantId), myCamps(uid, tenantId)]);
  const isL3 = lines.some((l) => l.l3UserId === uid);
  const l34 = isL3 || l4;

  const where: Prisma.CampaignApprovalWhereInput[] = [];
  if (q.sl) where.push({ serviceLine: q.sl });
  if (q.bu) where.push({ businessUnit: q.bu });
  if (q.view === "mine") where.push({ id: { in: mine } });
  else if (q.view === "created") where.push({ createdById: uid });
  else if (!admin)
    where.push({ OR: [{ createdById: uid }, { l1UserId: uid }, { l2UserId: uid }, { l3UserId: uid }, { l4UserId: uid }, { id: { in: my } }] });
  if (q.status === "restored") {
    if (!l34) where.push({ id: { in: [] } });
    else where.push({ decisions: { some: { action: "restored" } } });
  } else if (q.status === "rejected") where.push({ OR: [{ status: "rejected" }, { spocs: { some: { status: "rejected" } } }] });
  else if (q.status === "approved") where.push({ OR: [{ status: "approved" }, { id: { in: my } }] });
  else if (q.status === "pending") where.push({ status: "pending" });

  let rows = await prisma.campaignApproval.findMany({
    where: { AND: where },
    include: {
      campaign: { select: { id: true, name: true, campaignNo: true, scheduledAt: true, audience: true, templateId: true, template: { select: { name: true } } } },
      decisions: { orderBy: { at: "asc" } },
    },
    orderBy: { submittedAt: "desc" },
    take: 500,
  });
  // send-date range (and pending first)
  if (q.from || q.to)
    rows = rows.filter((r) => {
      const d = istDay(sendAt(r.campaign));
      return !!d && (!q.from || d >= q.from) && (!q.to || d <= q.to);
    });
  rows.sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending") || +b.submittedAt - +a.submittedAt);
  // a level-3 approver (not level 4) sees only their service line's campaigns, unless they made it / are L1 / L3 on it
  if (isL3 && !l4 && !admin) {
    const mySl = lines.filter((l) => l.l3UserId === uid).map((l) => l.serviceLine);
    rows = rows.filter((r) => r.createdById === uid || r.l1UserId === uid || r.l3UserId === uid || mySl.includes(r.serviceLine));
  }
  for (const r of rows) await catchUp(r);

  const aIds = rows.map((r) => r.id);
  // segment tabs (CASPA: usertype 35 and admin): which SPOCs fall in IT / Non-IT / IT-expenses / implementor / donor.
  // Worked out while the big list below is read, the five tabs together: each is a trip to the database.
  const segOn = req.user.isSuperAdmin || req.user.caspaUserType === 35;
  const segments = (async () => {
    const seg = new Map<string, string[]>();
    if (!segOn || !aIds.length) return seg;
    const all = (await prisma.campaignApprovalSpoc.findMany({ where: { approvalId: { in: aIds } }, select: { spocId: true }, distinct: ["spocId"] })).map((x) => x.spocId);
    const hits = await Promise.all(
      SEGMENTS.map((s) => prisma.clientSpoc.findMany({ where: { AND: [{ id: { in: all } }, segmentWhere(s)!] }, select: { id: true } })),
    );
    SEGMENTS.forEach((s, i) => hits[i]!.forEach((h) => seg.set(h.id, [...(seg.get(h.id) ?? []), s])));
    return seg;
  })();
  segments.catch(() => undefined); // if the list below fails first, that error is the one to report
  const recips = aIds.length
    ? await prisma.$queryRaw<
        {
          approval_id: string; spoc_id: string; status: string; name: string; designation: string; email: string | null;
          client_id: string; client: string; ccat: string; bu: string | null; sl: string | null; sales_ids: string[] | null; sales: string | null;
          sent: string | null; sender: string | null;
        }[]
      >`
      SELECT cas."approvalId" approval_id, cas."spocId" spoc_id, cas.status,
        trim(s."firstName" || ' ' || coalesce(s."lastName", '')) name, coalesce(s.designation, '') designation, s.email,
        c.id client_id, c.name client, coalesce(cat.label, '') ccat,
        coalesce(bu.code, bu.name) bu, coalesce(sl.code, sl.name) sl,
        (SELECT array_agg(a."userId") FROM "ClientAssignment" a WHERE a."clientId" = c.id AND a.role = 'SALES' AND a."endedAt" IS NULL) sales_ids,
        (SELECT string_agg(trim(u."firstName" || ' ' || coalesce(u."lastName", '')), ', ') FROM "ClientAssignment" a JOIN "User" u ON u.id = a."userId"
          WHERE a."clientId" = c.id AND a.role = 'SALES' AND a."endedAt" IS NULL) sales,
        (SELECT r.status::text FROM "CampaignRecipient" r WHERE r."campaignId" = ca."campaignId" AND r."spocId" = s.id ORDER BY r."createdAt" LIMIT 1) sent,
        (SELECT r."senderEmail" FROM "CampaignRecipient" r WHERE r."campaignId" = ca."campaignId" AND r."spocId" = s.id AND r."senderEmail" IS NOT NULL LIMIT 1) sender
      FROM "CampaignApprovalSpoc" cas
      JOIN "CampaignApproval" ca ON ca.id = cas."approvalId"
      JOIN "ClientSpoc" s ON s.id = cas."spocId"
      JOIN "Client" c ON c.id = s."clientId"
      LEFT JOIN "ClientRegistration" co ON co."clientId" = c.id
      LEFT JOIN "Lookup" cat ON cat.id = co."categoryId"
      LEFT JOIN "BusinessUnit" bu ON bu.id = s."businessUnitId"
      LEFT JOIN "ServiceLine" sl ON sl.id = s."serviceLineId"
      WHERE cas."approvalId" = ANY(${aIds})
      ORDER BY c.name, name`
    : [];
  const seg = await segments;

  const userIds = new Set<string>([uid]);
  for (const r of rows) [r.createdById, r.l1UserId, r.l2UserId, r.l3UserId, r.l4UserId].forEach((x) => x && userIds.add(x));
  const salesByAppr = new Map<string, Map<string, string[]>>();
  for (const r of rows)
    if (stageOf(r) === 2 && !r.businessUnit) {
      const m = await salesRows(r.id);
      salesByAppr.set(r.id, m);
      for (const us of m.values()) us.forEach((u) => userIds.add(u));
    }
  const users = await prisma.user.findMany({ where: { id: { in: [...userIds] } }, select: { id: true, firstName: true, lastName: true } });
  const nm = (u: string | null) => {
    if (!u) return "";
    const x = users.find((y) => y.id === u);
    return x ? [x.firstName, x.lastName].filter(Boolean).join(" ") : "—";
  };

  // BG20: approved after its send time, with mail still to go → suggest the next slot
  const late = rows.filter((r) => r.status === "approved" && (sendAt(r.campaign)?.getTime() ?? Infinity) < Date.now()).map((r) => r.campaignId);
  const unsent = new Set(
    late.length
      ? (
          await prisma.campaignRecipient.groupBy({ by: ["campaignId"], where: { campaignId: { in: late }, stage: "FRESH", status: "PENDING" } })
        ).map((g) => g.campaignId)
      : [],
  );

  const out = [];
  for (const r of rows) {
    const stage = stageOf(r);
    const salesOnly = !admin && ![r.createdById, r.l1UserId, r.l2UserId, r.l3UserId, r.l4UserId].includes(uid);
    let list = recips.filter((x) => x.approval_id === r.id);
    const total = list.length;
    if (salesOnly) {
      const decided = new Set(r.decisions.filter((d) => d.userId === uid).flatMap((d) => d.spocIds));
      list = list.filter((x) => (x.sales_ids ?? []).includes(uid) || decided.has(x.spoc_id));
    }
    const history = (sid: string) =>
      r.decisions.filter((d) => d.spocIds.includes(sid)).map((d) => ({ level: d.level, action: d.action, user: d.userName, at: d.at, comment: d.comment }));
    // which SPOCs this status filter keeps
    if (q.status !== "any") {
      const keep = (x: (typeof list)[number]) => {
        if (q.status === "restored") return history(x.spoc_id).some((h) => h.action === "restored");
        if (salesOnly) {
          if (q.status === "pending") return x.status === P(2);
          if (q.status === "approved") return x.status !== "rejected" && (x.status === "approved" || history(x.spoc_id).some((h) => h.level === 2 && h.action === "approved"));
          return x.status === "rejected";
        }
        if (q.status === "pending") return true;
        return q.status === "rejected" ? x.status === "rejected" : x.status === "approved";
      };
      if (!salesOnly && q.status === "approved" && r.status !== "approved") continue; // came in only for the sales view
      const kept = list.filter(keep);
      if (list.length && !kept.length) continue;
      list = kept;
    }
    const sales = salesByAppr.get(r.id) ?? new Map<string, string[]>();
    const mineS = new Set([...sales].filter(([, us]) => us.includes(uid)).map(([k]) => k));
    let myTurn = stage === 2 && !r.businessUnit ? mineS.size > 0 : stage > 0 && lvUser(r, stage) === uid;
    let actLevel = stage;
    if (stage >= 2 && !myTurn && r.status === "pending" && !r.imported)
      for (const en of [3, 4])
        if (stage < en && lvUser(r, en) === uid && list.some((x) => x.status === P(en))) {
          actLevel = en;
          myTurn = true;
          break;
        }
    if (r.imported) myTurn = false;
    // comments: the same decision over many SPOCs is one entry
    const comments = r.decisions.map((d) => ({ level: d.level, user: d.userName, action: d.action, comment: d.comment, at: d.at, spocCount: d.spocIds.length }));
    const meta = ((r.campaign.audience as { caspa?: { templateType?: string; templateName?: string } } | null)?.caspa ?? {}) as {
      templateType?: string;
      templateName?: string;
    };
    out.push({
      id: r.id,
      campaignId: r.campaign.id,
      name: r.campaign.campaignNo ?? r.campaign.name,
      title: r.campaign.name,
      serviceLine: r.serviceLine,
      businessUnit: r.businessUnit,
      category: r.category,
      createdBy: nm(r.createdById),
      createdById: r.createdById,
      submittedAt: r.submittedAt,
      sendAt: sendAt(r.campaign),
      sender: list.find((x) => x.sender)?.sender ?? null,
      templateType: meta.templateType ?? (r.campaign.templateId ? "generic" : "personal"),
      templateName: meta.templateName ?? r.campaign.template?.name ?? null,
      status: r.status,
      imported: r.imported,
      oneLevel: r.oneLevel,
      stage,
      levels: [
        { n: 1, user: nm(r.l1UserId), status: r.l1Status, at: r.l1At, note: r.l1Note },
        {
          n: 2,
          user: r.businessUnit ? nm(r.l2UserId) : [...new Set([...sales.values()].flat())].map(nm).join(", "),
          status: r.l2Status,
          at: r.l2At,
          note: r.l2Note,
        },
        { n: 3, user: nm(r.l3UserId), status: r.l3Status, at: r.l3At, note: r.l3Note },
        { n: 4, user: nm(r.l4UserId), status: r.l4Status, at: r.l4At, note: r.l4Note },
      ],
      spocCount: r.spocCount,
      salesOnly,
      l2DoneByMe: salesOnly && stage === 2 && !mineS.size,
      myTurn,
      actLevel,
      slot: unsent.has(r.campaignId) ? { passed: true, at: sendAt(r.campaign), suggested: nextSlot(sendAt(r.campaign)!) } : null,
      canReslot: unsent.has(r.campaignId) && (req.user.isSuperAdmin || r.createdById === uid || r.l4UserId === uid),
      comments,
      recipientsTotal: total,
      // on my turn all of them: an un-ticked SPOC is rejected, so none may be missing from the screen
      recipients: (myTurn ? list : list.slice(0, 500)).map((x) => {
        const h = history(x.spoc_id);
        const l2 = h.filter((c) => c.level === 2);
        return {
          spocId: x.spoc_id,
          name: x.name,
          designation: x.designation,
          email: x.email,
          clientId: x.client_id,
          client: x.client,
          clientCategory: x.ccat,
          bu: x.bu ?? "",
          sl: x.sl ?? "",
          assignedSales: x.sales ?? "",
          approvalStatus: x.status,
          sendStatus: x.sent,
          segments: seg.get(x.spoc_id) ?? [],
          history: h,
          l2By: l2.map((c) => `${c.user} (${c.action})`).join(", "),
          l2Wait: !l2.length && sales.has(x.spoc_id) ? (sales.get(x.spoc_id) ?? []).map(nm).join(", ") : "",
          canTick: myTurn && x.status === P(actLevel) && (actLevel !== 2 || mineS.has(x.spoc_id)),
          canRestore: myTurn && stage >= 3 && actLevel === stage && x.status === "rejected",
        };
      }),
    });
  }

  // send dates with campaigns waiting for me → the date chips
  const mineRows = await prisma.campaignApproval.findMany({
    where: { id: { in: mine }, ...(q.sl && { serviceLine: q.sl }) },
    select: { campaign: { select: { scheduledAt: true, audience: true } } },
  });
  const perDate: Record<string, number> = {};
  for (const m of mineRows) {
    const d = istDay(sendAt(m.campaign));
    if (d) perDate[d] = (perDate[d] ?? 0) + 1;
  }
  res.json({
    success: true,
    data: {
      rows: out,
      me: { id: uid, name: nm(uid), isL4: l4, isL34: l34, admin, segments: segOn },
      pendingDates: Object.entries(perDate)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, n]) => ({ date, n })),
    },
  });
};

// ── who approves whom (admin) ───────────────────────────────────────────────────────────────────────────────────
export const approvalRulesBody = z.object({
  chains: z
    .array(z.object({ creatorId: z.string().uuid().nullable(), l1UserId: z.string().uuid().nullable(), l4UserId: z.string().uuid() }))
    .max(500),
  lines: z
    .array(z.object({ serviceLine: z.enum(["CSR", "KaaS", "TaaS"]), l3UserId: z.string().uuid().nullable(), salesLevel: z.boolean() }))
    .max(10),
  // BG16 / BG17 / BG18 — CASPA's B2G lists; omit to leave them as they are
  buRules: z
    .array(
      z.object({
        businessUnit: z.enum(["B2G"]),
        peers: z.record(z.string().uuid(), z.string().uuid()),
        l2UserId: z.string().uuid().nullable(),
        l3UserId: z.string().uuid().nullable(),
        l4UserId: z.string().uuid().nullable(),
        creatorIds: z.array(z.string().uuid()).max(100),
        escalateMinutes: z.number().int().min(0).max(10080),
      }),
    )
    .max(5)
    .optional(),
});

export const getApprovalRules = async (req: Request, res: Response) => {
  const [chains, lines, buRules] = await Promise.all([
    prisma.campaignApprovalChain.findMany({ where: { tenantId: req.user.tenantId } }),
    prisma.campaignApprovalLine.findMany({ where: { tenantId: req.user.tenantId }, orderBy: { serviceLine: "asc" } }),
    prisma.campaignApprovalBuRule.findMany({ where: { tenantId: req.user.tenantId }, orderBy: { businessUnit: "asc" } }),
  ]);
  const buIds = buRules.flatMap((b) => [
    b.l2UserId, b.l3UserId, b.l4UserId, ...b.creatorIds,
    ...Object.entries((b.peers ?? {}) as Record<string, string>).flat(),
  ]);
  const ids = [
    ...new Set([...chains.flatMap((c) => [c.creatorId, c.l1UserId, c.l4UserId]), ...lines.map((l) => l.l3UserId), ...buIds].filter(Boolean)),
  ] as string[];
  const us = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true } });
  const names = Object.fromEntries(us.map((u) => [u.id, [u.firstName, u.lastName].filter(Boolean).join(" ")]));
  res.json({ success: true, data: { chains, lines, buRules, names } });
};

export const putApprovalRules = async (req: Request, res: Response) => {
  if (!req.user.isSuperAdmin) throw ApiError(403, "Only a super admin can change who approves", "ADMINS_ONLY");
  const b = req.validatedBody as z.infer<typeof approvalRulesBody>;
  const t = req.user.tenantId;
  if (new Set(b.chains.map((c) => c.creatorId ?? "")).size !== b.chains.length) throw ApiError(400, "One chain per creator", "DUPLICATE");
  await prisma.$transaction(async (tx) => {
    await tx.campaignApprovalChain.deleteMany({ where: { tenantId: t } });
    if (b.chains.length) await tx.campaignApprovalChain.createMany({ data: b.chains.map((c) => ({ ...c, tenantId: t })) });
    await tx.campaignApprovalLine.deleteMany({ where: { tenantId: t } });
    if (b.lines.length) await tx.campaignApprovalLine.createMany({ data: b.lines.map((l) => ({ ...l, tenantId: t })) });
    if (b.buRules) {
      await tx.campaignApprovalBuRule.deleteMany({ where: { tenantId: t } });
      if (b.buRules.length) await tx.campaignApprovalBuRule.createMany({ data: b.buRules.map((r) => ({ ...r, tenantId: t })) });
    }
  });
  res.json({ success: true, data: { chains: b.chains.length, lines: b.lines.length } });
};

// ── GET /campaign-approvals/by-campaign/:id — one campaign's approval (null = not submitted)
export const approvalOfCampaign = async (req: Request, res: Response) => {
  const { id } = req.validatedParams as { id: string };
  const a = await prisma.campaignApproval.findUnique({ where: { campaignId: id }, select: { id: true, imported: true } });
  res.json({ success: true, data: a ? { ...(await approvalSummary(a.id)), imported: a.imported } : null });
};
