// File: waCampaign.controller.ts
// Path: src/controller/waCampaign.controller.ts
//
// CASPA WhatsApp Pre-Campaigns (view_spoc_csr_dashboard.php ?api=wa_camp_approval, wapc_*, 26 Nov 2026):
//   G2 WA Create Campaign  POST /wa-campaigns         the ticked SPOCs + an approved WhatsApp message, scheduled for a
//                                                      date / time at least 2 days ahead (IST), for 2-level approval
//                          GET  /wa-campaigns/info    the creator's approval chain (Level 1 → Level 2), caps
//                          GET  /wa-campaigns/usage   how often each message was already sent (CASPA wa_msgnames)
// Level 1 = the creator's e-mail chain L1, Level 2 = its final approver (CASPA wapc_chain = b2ispoc_apprChain: first
// and last of the chain). A level whose approver is the creator passes by itself; no Level 1 → one level only.
// The Campaign stays DRAFT, so n8n never sees it, until Level 2 approves (G4); then only the approved SPOCs stay and
// it becomes SCHEDULED at its time. ▶ Send Now is the existing POST /whatsapp/send (queued at once, no approval).

import { NOT_PERSONAL_TEXT, personalOk } from "@/services/waPersonal.service";
import { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { ApiError } from "@/utils/httpError";
import { chainFor } from "@/controller/campaignApproval.controller";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";
import { mobile10, offeredWaMessages } from "@/controller/whatsapp.controller";
import { waemApprovers } from "@/services/waEmailBridge.service";

export const WA_CAMP_MAX = 5000; // CASPA: up to 5,000 contacts in one campaign
const AHEAD_MS = 2 * 86_400_000; // CASPA: schedule at least 2 days ahead

const fullName = (u: { firstName: string; lastName: string | null } | null | undefined) =>
  u ? [u.firstName, u.lastName].filter(Boolean).join(" ") : null;
export async function userNames(ids: (string | null | undefined)[]) {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return new Map<string, string>();
  const us = await prisma.user.findMany({ where: { id: { in: want } }, select: { id: true, firstName: true, lastName: true } });
  return new Map(us.map((u) => [u.id, fullName(u)!]));
}

/** CASPA wapc_chain: [Level 1, Level 2]; a chain of one = that person is the only (final) level */
export async function waChain(tenantId: string, creatorId: string) {
  const c = await chainFor(tenantId, creatorId, "CSR");
  let l1 = c.l1;
  let l2 = c.l4;
  if (!l2) (l2 = l1), (l1 = null);
  if (l1 && l1 === l2) l1 = null; // the same person twice decides once
  return { l1, l2 };
}

/** who may open the approval lists: super admins and everybody named in an approval chain (CASPA wapc_canSee) */
export async function waCanApprove(req: Request) {
  if (req.user.isSuperAdmin) return true;
  const n = await prisma.campaignApprovalChain.count({
    where: { tenantId: req.user.tenantId, OR: [{ l1UserId: req.user.id }, { l4UserId: req.user.id }] },
  });
  if (n) return true;
  const { l2 } = await waChain(req.user.tenantId, "__nobody__"); // the default chain's final approver
  return l2 === req.user.id;
}

export const waCampInfo = async (req: Request, res: Response) => {
  const { l1, l2 } = await waChain(req.user.tenantId, req.user.id);
  const names = await userNames([l1, l2]);
  res.json({
    success: true,
    data: {
      l1: l1 ? { id: l1, name: names.get(l1) ?? "—", self: l1 === req.user.id } : null,
      l2: l2 ? { id: l2, name: names.get(l2) ?? "—", self: l2 === req.user.id } : null,
      max: WA_CAMP_MAX,
      aheadDays: 2,
      canApprove: await waCanApprove(req),
    },
  });
};

/** CASPA ?api=wa_msgnames: per message, how many times it went out and when last (every sender, this list) */
export const waCampUsage = async (req: Request, res: Response) => {
  const camps = await prisma.campaign.findMany({
    where: { tenantId: req.user.tenantId, channel: "WHATSAPP", waProgrammeId: { not: null } },
    select: { id: true, waProgrammeId: true },
  });
  const prog = new Map(camps.map((c) => [c.id, c.waProgrammeId!]));
  const rows = camps.length
    ? await prisma.campaignRecipient.groupBy({
        by: ["campaignId"],
        where: { campaignId: { in: [...prog.keys()] }, sentAt: { not: null } },
        _count: { _all: true },
        _max: { sentAt: true },
      })
    : [];
  const out: Record<string, { n: number; last: Date | null }> = {};
  for (const r of rows) {
    const k = prog.get(r.campaignId)!;
    const o = (out[k] ??= { n: 0, last: null });
    o.n += r._count._all;
    if (r._max.sentAt && (!o.last || r._max.sentAt > o.last)) o.last = r._max.sentAt;
  }
  res.json({ success: true, data: out });
};

export const waCampCreateBody = z.object({
  spocIds: z.array(z.string().uuid()).min(1, "No contact selected.").max(WA_CAMP_MAX, "Up to 5,000 contacts in one campaign."),
  programmeId: z.string().uuid(),
  /** India time, as CASPA: "YYYY-MM-DD HH:MM" */
  scheduledAt: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/, "Pick the date and time."),
});

type Contact = { id: string; clientId: string; mobile: string };
type Msg = { id: string; name: string; template: { id: string; body: string } };

/** one WhatsApp campaign waiting for its 2 levels — from 📅 Schedule, or one day's batch of a 🔁 daily plan */
export async function makeWaCampaign(
  tx: Prisma.TransactionClient,
  o: { tenantId: string; creatorId: string; msg: Msg; ok: Contact[]; day: string; time: string; plan?: { id: string; list: string } },
) {
  const { tenantId, creatorId, msg, ok, day, time, plan } = o;
  const at = new Date(`${day}T${time}:00+05:30`);
  // CASPA's levels: a level whose approver is the creator is approved at once; no Level 1 → Level 2 is pending now
  const { l1, l2 } = await waChain(tenantId, creatorId);
  const now = new Date();
  const l1Status = !l1 ? "skipped" : l1 === creatorId ? "approved" : "pending";
  let l2Status = l2 === creatorId ? "approved" : "waiting";
  if (l1Status !== "pending" && l2Status === "waiting") l2Status = "pending";
  const final = l1Status !== "pending" && l2Status === "approved";
  const spocStatus = final ? "approved" : l1Status === "pending" ? "pending_approval1" : "pending_approval2";

  const year = now.getFullYear();
  const soFar = await tx.campaign.count({ where: { createdAt: { gte: new Date(`${year}-01-01`) } } });
  const c = await tx.campaign.create({
    data: {
      tenantId,
      name: `WhatsApp · ${msg.name}${plan ? ` · ${plan.list}` : ""} · ${day} ${time}`,
      campaignNo: `CMP-${year}-${String(soFar + 1).padStart(4, "0")}`,
      channel: "WHATSAPP",
      status: final ? "SCHEDULED" : "DRAFT", // DRAFT: n8n's due list never sees it until Level 2 approves
      scheduledAt: at,
      campaignDate: new Date(`${day}T00:00:00Z`),
      campaignTime: time,
      audience: { spocIds: ok.map((x) => x.id) },
      skipAlreadyCampaigned: false,
      createdById: creatorId,
      waProgrammeId: msg.id,
      waTemplateId: msg.template.id,
      messages: { create: [{ stage: "FRESH", subject: null, body: msg.template.body }] },
    },
    select: { id: true, campaignNo: true },
  });
  // the recipients exist from now, so "already got this message" and the contact's history count them
  await tx.campaignRecipient.createMany({
    data: ok.map((x) => ({ campaignId: c.id, spocId: x.id, clientId: x.clientId, stage: "FRESH" as const, phone: x.mobile, status: "PENDING" as const })),
    skipDuplicates: true,
  });
  await tx.waCampaignApproval.create({
    data: {
      tenantId,
      campaignId: c.id,
      planId: plan?.id ?? null,
      createdById: creatorId,
      scheduledAt: at,
      spocCount: ok.length,
      l1UserId: l1,
      l1Status,
      l1At: l1Status === "approved" ? now : null,
      l2UserId: l2,
      l2Status,
      l2At: l2Status === "approved" ? now : null,
      status: final ? "approved" : "pending",
      spocs: { create: ok.map((x) => ({ spocId: x.id, mobile: x.mobile, status: spocStatus })) },
    },
  });
  return { id: c.id, campaignNo: c.campaignNo, l1, l2, l1Status, l2Status, final };
}

type Skip = { spocId: string; name: string; text: string };

export const createWaCampaign = async (req: Request, res: Response) => {
  const b = req.validatedBody as z.infer<typeof waCampCreateBody>;
  const uid = req.user.id;
  const tenantId = req.user.tenantId;
  const [day, time] = b.scheduledAt.split(" ") as [string, string];
  const at = new Date(`${day}T${time}:00+05:30`);
  if (Number.isNaN(at.getTime())) throw ApiError(400, "Bad date / time.", "BAD_TIME");
  if (at.getTime() < Date.now() + AHEAD_MS) throw ApiError(400, "Schedule at least 2 days ahead - the approvers need the time.", "TOO_SOON");
  const msg = (await offeredWaMessages(tenantId)).find((m) => m.id === b.programmeId);
  if (!msg) throw ApiError(409, "That message is not available any more. Choose it again.", "MESSAGE_GONE");

  // only the SPOCs this person can act on (the roster's scope), with a valid Indian mobile; one per mobile
  const ids = [...new Set(b.spocIds)];
  const scope = await spocListWhere(req, EMPTY_LIST_QUERY);
  const spocs = await prisma.clientSpoc.findMany({
    where: { AND: [scope, { id: { in: ids } }] },
    select: { id: true, firstName: true, lastName: true, phone: true, clientId: true, serviceLine: { select: { code: true } } },
  });
  const byId = new Map(spocs.map((s) => [s.id, s]));
  const personal = await personalOk(tenantId, spocs); // SL13: CASPA b2ispoc_waKeepPersonal
  const skipped: Skip[] = [];
  const ok: { id: string; clientId: string; mobile: string }[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const s = byId.get(id);
    if (!s) { skipped.push({ spocId: id, name: "—", text: "Not in your list any more" }); continue; }
    const name = fullName(s)!;
    const m = mobile10(s.phone);
    if (!m) { skipped.push({ spocId: id, name, text: "No valid 10-digit mobile" }); continue; }
    if (!personal.get(id)) { skipped.push({ spocId: id, name, text: NOT_PERSONAL_TEXT }); continue; }
    if (seen.has(m)) { skipped.push({ spocId: id, name, text: "Same mobile as another SPOC in this campaign" }); continue; }
    seen.add(m);
    ok.push({ id, clientId: s.clientId, mobile: m });
  }
  if (!ok.length) throw ApiError(400, "None of the selected contacts have a valid mobile in your list.", "NOTHING_LEFT");

  const made = await prisma.$transaction((tx) =>
    makeWaCampaign(tx, { tenantId, creatorId: uid, msg: { id: msg.id, name: msg.name, template: msg.template! }, ok, day, time }),
  );
  const { l1, l2, l1Status, l2Status, final } = made;
  const names = await userNames([l1, l2]);
  res.status(201).json({
    success: true,
    data: {
      campaignId: made.id,
      campaignNo: made.campaignNo,
      message: msg.name,
      count: ok.length,
      skipped,
      final,
      scheduledAt: at,
      l1: l1 ? { name: names.get(l1) ?? "—", status: l1Status } : null,
      l2: l2 ? { name: names.get(l2) ?? "—", status: l2Status } : null,
    },
  });
};

/* ═════════ G4 WhatsApp Approvals (CASPA wa_camp_approval list / count / approve / reject) ═════════
   view=mine     waiting for me now (I am the pending level's approver)
   view=created  the campaigns I created (G6 📜 My WhatsApp campaigns)
   view=all      super admins everything; others what they created or approve
   kind=all | sched | email (CASPA, 23 Dec 2026): WhatsApp only, or made from an e-mail campaign (CASPA WAEM-…). The
   e-mail ones have one level that EITHER WAEM approver decides, so they wait for both of them. */

const mineWhere = (uid: string, waem: boolean) => ({
  OR: [
    { l1UserId: uid, l1Status: "pending" },
    { l2UserId: uid, l2Status: "pending" },
    ...(waem ? [{ source: "email", l2Status: "pending" }] : []),
  ],
});
const isWaemApprover = async (req: Request) => (await waemApprovers(req.user.tenantId)).some((a) => a.id === req.user.id);

export const waApprCount = async (req: Request, res: Response) => {
  const mine = await prisma.waCampaignApproval.count({
    where: { tenantId: req.user.tenantId, status: "pending", ...mineWhere(req.user.id, await isWaemApprover(req)) },
  });
  res.json({ success: true, data: { mine } });
};

export const waApprListQuery = z.object({
  view: z.enum(["mine", "created", "all"]).default("mine"),
  status: z.enum(["any", "pending", "approved", "rejected"]).default("any"),
  kind: z.enum(["all", "sched", "email"]).default("all"),
});

export const waApprList = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof waApprListQuery>;
  const uid = req.user.id;
  const approvers = await waemApprovers(req.user.tenantId);
  const waem = approvers.some((a) => a.id === uid);
  const view =
    q.view === "mine"
      ? mineWhere(uid, waem)
      : q.view === "created"
        ? { createdById: uid }
        : req.user.isSuperAdmin
          ? {}
          : { OR: [{ createdById: uid }, { l1UserId: uid }, { l2UserId: uid }, ...(waem ? [{ source: "email" }] : [])] };
  const rows = await prisma.waCampaignApproval.findMany({
    where: {
      tenantId: req.user.tenantId,
      ...view,
      ...(q.kind !== "all" && { source: q.kind === "email" ? "email" : "manual" }),
      ...(q.status !== "any" && { status: q.status }),
    },
    orderBy: { createdAt: "desc" },
    take: 500,
    include: {
      campaign: {
        select: { id: true, campaignNo: true, name: true, status: true, dispatchedAt: true, waProgrammeId: true, waProgramme: { select: { name: true } } },
      },
      spocs: {
        take: 1000,
        orderBy: { spoc: { client: { name: "asc" } } },
        select: {
          spocId: true, mobile: true, status: true,
          spoc: {
            select: {
              firstName: true, lastName: true, designation: true, clientId: true,
              businessUnit: { select: { code: true, name: true } },
              serviceLine: { select: { code: true, name: true } },
              client: { select: { name: true, company: { select: { category: { select: { label: true } } } } } },
            },
          },
        },
      },
    },
  });
  const names = await userNames(rows.flatMap((r) => [r.createdById, r.l1UserId, r.l2UserId]));
  const nm = (id: string | null) => (id ? (names.get(id) ?? "—") : null);
  const data = rows
    .map((r) => {
      const lvl = r.status !== "pending" ? 0 : r.l1Status === "pending" ? 1 : r.l2Status === "pending" ? 2 : 0;
      const myTurn = (lvl === 1 && r.l1UserId === uid) || (lvl === 2 && (r.l2UserId === uid || (waem && r.source === "email")));
      return {
        id: r.id, campaignId: r.campaignId, campaignNo: r.campaign.campaignNo, campaignName: r.campaign.name,
        campaignStatus: r.campaign.status, sentAt: r.campaign.dispatchedAt,
        kind: r.source === "email" ? ("email" as const) : ("sched" as const), daily: !!r.planId,
        message: r.campaign.waProgramme?.name ?? "", messageId: r.campaign.waProgrammeId, scheduledAt: r.scheduledAt, createdAt: r.createdAt,
        createdBy: nm(r.createdById), spocCount: r.spocCount, status: r.status, level: lvl, myTurn,
        l1: { name: nm(r.l1UserId), status: r.l1Status, at: r.l1At, note: r.l1Note },
        l2: {
          // CASPA "Siva or Harshida": either of them may decide an e-mail-born campaign
          name: r.source === "email" && r.l2Status === "pending" ? approvers.map((a) => a.name).join(" or ") || "—" : nm(r.l2UserId),
          status: r.l2Status, at: r.l2At, note: r.l2Note,
        },
        recipients: r.spocs.map((x) => ({
          spocId: x.spocId, clientId: x.spoc.clientId, client: x.spoc.client.name,
          category: x.spoc.client.company?.category?.label ?? "",
          bu: x.spoc.businessUnit?.code ?? x.spoc.businessUnit?.name ?? "",
          sl: x.spoc.serviceLine?.code ?? x.spoc.serviceLine?.name ?? "",
          name: fullName(x.spoc)!, designation: x.spoc.designation ?? "", mobile: x.mobile, status: x.status,
        })),
      };
    })
    // CASPA: pending first, then newest
    .sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending"));
  res.json({ success: true, data });
};

export const waApprDecideBody = z.object({
  /** approve: the ticked SPOCs (the rest at this level are rejected); omitted = all of them */
  spocIds: z.array(z.string().uuid()).optional(),
  /** the un-ticked ones, all others are approved — the list shows at most 1,000 contacts of a campaign, so naming the
   *  ticked ones would reject every contact beyond it */
  exceptIds: z.array(z.string().uuid()).optional(),
  /** CASPA (7 Dec 2026): a comment is required */
  note: z.string().trim().min(1, "A comment is required.").max(500),
});

/** SPOCs rejected at any level lose their queued (PENDING) message, so "already got this message" no longer counts them */
async function dropRejected(tx: Prisma.TransactionClient, campaignId: string, approvalId: string) {
  const rej = await tx.waCampaignApprovalSpoc.findMany({ where: { approvalId, status: "rejected" }, select: { spocId: true } });
  if (rej.length)
    await tx.campaignRecipient.deleteMany({ where: { campaignId, status: "PENDING", spocId: { in: rej.map((r) => r.spocId) } } });
}

const decideWa = (act: "approve" | "reject") => async (req: Request, res: Response) => {
  const b = req.validatedBody as z.infer<typeof waApprDecideBody>;
  const { id } = req.validatedParams as { id: string };
  const uid = req.user.id;
  const r = await prisma.waCampaignApproval.findFirst({ where: { id, tenantId: req.user.tenantId } });
  if (!r || r.status !== "pending") throw ApiError(409, "This campaign is no longer waiting for approval.", "NOT_PENDING");
  const lvl = r.l1Status === "pending" ? 1 : r.l2Status === "pending" ? 2 : 0;
  const approver = lvl === 1 ? r.l1UserId : lvl === 2 ? r.l2UserId : null;
  // CASPA: an e-mail-born campaign (WAEM) is ONE level, and EITHER WAEM approver (Siva or Harshida) decides it
  const waemOk = lvl === 2 && r.source === "email" && (await waemApprovers(req.user.tenantId)).some((a) => a.id === uid);
  if (!lvl || (approver !== uid && !waemOk)) throw ApiError(403, "Only the pending approver can do this.", "NOT_YOUR_TURN");
  if (waemOk && approver !== uid) await prisma.waCampaignApproval.update({ where: { id }, data: { l2UserId: uid } }); // who actually decided
  const now = new Date();
  const from = lvl === 1 ? "pending_approval1" : "pending_approval2";
  const L = lvl === 1 ? { status: "l1Status", at: "l1At", note: "l1Note" } : { status: "l2Status", at: "l2At", note: "l2Note" };
  const rejectAll = async (tx: Prisma.TransactionClient) => {
    await tx.waCampaignApprovalSpoc.updateMany({ where: { approvalId: id, status: from }, data: { status: "rejected" } });
    await tx.waCampaignApproval.update({ where: { id }, data: { [L.status]: "rejected", [L.at]: now, [L.note]: b.note, status: "rejected" } });
    await dropRejected(tx, r.campaignId, id);
    await tx.campaign.update({ where: { id: r.campaignId }, data: { status: "CANCELLED" } });
  };

  const out = await prisma.$transaction(async (tx) => {
    if (act === "reject") {
      await rejectAll(tx);
      return { status: "rejected" as const };
    }
    const to = lvl === 1 ? "pending_approval2" : "approved";
    if (b.exceptIds?.length)
      await tx.waCampaignApprovalSpoc.updateMany({ where: { approvalId: id, status: from, spocId: { in: b.exceptIds } }, data: { status: "rejected" } });
    if (b.spocIds) {
      await tx.waCampaignApprovalSpoc.updateMany({ where: { approvalId: id, status: from, spocId: { in: b.spocIds } }, data: { status: to } });
      await tx.waCampaignApprovalSpoc.updateMany({ where: { approvalId: id, status: from }, data: { status: "rejected" } });
    } else {
      await tx.waCampaignApprovalSpoc.updateMany({ where: { approvalId: id, status: from }, data: { status: to } });
    }
    const okN = await tx.waCampaignApprovalSpoc.count({ where: { approvalId: id, status: to } });
    const noN = await tx.waCampaignApprovalSpoc.count({ where: { approvalId: id, status: "rejected" } });
    if (!okN) {
      await rejectAll(tx);
      return { status: "rejected" as const, rejected: noN };
    }
    await dropRejected(tx, r.campaignId, id);
    if (lvl === 1) {
      await tx.waCampaignApproval.update({
        where: { id },
        data: { l1Status: "approved", l1At: now, l1Note: b.note, l2Status: "pending", spocCount: okN },
      });
      return { status: "pending" as const, next: "level 2", approved: okN, rejected: noN };
    }
    await tx.waCampaignApproval.update({
      where: { id },
      data: { l2Status: "approved", l2At: now, l2Note: b.note, status: "approved", spocCount: okN },
    });
    // released: n8n's due list picks it up at its time, with only the approved SPOCs
    const approved = await tx.waCampaignApprovalSpoc.findMany({ where: { approvalId: id, status: "approved" }, select: { spocId: true } });
    await tx.campaign.update({
      where: { id: r.campaignId },
      data: { status: "SCHEDULED", audience: { spocIds: approved.map((a) => a.spocId) } },
    });
    return { status: "approved" as const, released: okN, rejected: noN };
  });
  res.json({ success: true, data: out });
};
export const approveWaCampaign = decideWa("approve");
export const rejectWaCampaign = decideWa("reject");

/* ═════════ G9 📧 Email → WhatsApp Report (CASPA wa_camp_approval act=waem) ═════════
   The WhatsApp campaigns made from e-mail campaigns (waemBridge): which e-mail campaign, its category, the message, when,
   the approval (one level, Siva or Harshida), how many contacts, how many of the e-mail's SPOCs had no mobile, and the
   results so far. Everyone sees the ones from the e-mails THEY sent; admins and the WAEM approvers see all (latest 60). */
export const waemReport = async (req: Request, res: Response) => {
  const uid = req.user.id;
  const approvers = await waemApprovers(req.user.tenantId);
  const isApprover = approvers.some((a) => a.id === uid);
  const all = req.user.isSuperAdmin || isApprover;
  const rows = await prisma.waCampaignApproval.findMany({
    where: { tenantId: req.user.tenantId, source: "email", ...(!all && { createdById: uid }) },
    orderBy: { createdAt: "desc" },
    take: 60,
    include: {
      campaign: {
        select: {
          id: true, campaignNo: true, name: true, status: true, dispatchedAt: true, waProgramme: { select: { name: true } },
          recipients: { select: { status: true, sentAt: true, deliveredAt: true, openedAt: true, repliedAt: true, events: { where: { type: "FAILED" }, select: { raw: true }, take: 1 } } },
        },
      },
      _count: { select: { spocs: true } },
      spocs: { where: { status: "approved" }, select: { spocId: true } },
    },
  });
  const emailIds = [...new Set(rows.map((r) => r.emailCampaignId).filter((x): x is string => !!x))];
  const emails = new Map(
    (
      await prisma.campaign.findMany({
        where: { id: { in: emailIds } },
        select: { id: true, campaignNo: true, name: true, approval: { select: { category: true, serviceLine: true } }, _count: { select: { recipients: { where: { stage: "FRESH" } } } } },
      })
    ).map((e) => [e.id, e]),
  );
  const names = await userNames(rows.flatMap((r) => [r.createdById, r.l2UserId]));
  const data = rows.map((r) => {
    const e = r.emailCampaignId ? emails.get(r.emailCampaignId) : undefined;
    const t = { sent: 0, delivered: 0, read: 0, replied: 0, failed: 0, held: 0 };
    for (const x of r.campaign.recipients) {
      if (x.status === "FAILED") {
        t.failed++;
        if (JSON.stringify(x.events[0]?.raw ?? "").includes("131049")) t.held++; // Meta held it (marketing limit per person)
        continue;
      }
      if (!x.sentAt) continue;
      t.sent++;
      if (x.deliveredAt || x.openedAt || x.repliedAt) t.delivered++;
      if (x.openedAt || x.repliedAt) t.read++;
      if (x.repliedAt) t.replied++;
    }
    return {
      id: r.id, campaignId: r.campaignId, campaignNo: r.campaign.campaignNo,
      // as the WhatsApp Report names it, so a click there filters on this campaign
      name: r.campaign.campaignNo ? `${r.campaign.campaignNo} · ${r.campaign.name}` : r.campaign.name,
      email: e ? { id: e.id, name: e.campaignNo ? `${e.campaignNo} · ${e.name}` : e.name } : null,
      category: e?.approval?.category ?? e?.approval?.serviceLine ?? "",
      message: r.campaign.waProgramme?.name ?? "", scheduledAt: r.scheduledAt, createdAt: r.createdAt,
      createdBy: names.get(r.createdById) ?? "—", status: r.status, campaignStatus: r.campaign.status,
      l2: { name: r.status === "pending" ? approvers.map((a) => a.name).join(" or ") || "—" : (r.l2UserId ? names.get(r.l2UserId) ?? "—" : "—"), status: r.l2Status, at: r.l2At, note: r.l2Note },
      contacts: r._count.spocs, approved: r.spocs.length,
      skipped: e ? Math.max(0, e._count.recipients - r._count.spocs) : null, // the e-mail's SPOCs without a valid mobile
      sentAt: r.campaign.dispatchedAt, ...t,
      canDecide: r.status === "pending" && isApprover,
    };
  });
  res.json({ success: true, data: { rows: data, isApprover, approvers: approvers.map((a) => a.name) } });
};
