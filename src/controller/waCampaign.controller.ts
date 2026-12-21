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

import { Request, Response } from "express";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { ApiError } from "@/utils/httpError";
import { chainFor } from "@/controller/campaignApproval.controller";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";
import { mobile10, offeredWaMessages } from "@/controller/whatsapp.controller";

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
    select: { id: true, firstName: true, lastName: true, phone: true, clientId: true },
  });
  const byId = new Map(spocs.map((s) => [s.id, s]));
  const skipped: Skip[] = [];
  const ok: { id: string; clientId: string; mobile: string }[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const s = byId.get(id);
    if (!s) { skipped.push({ spocId: id, name: "—", text: "Not in your list any more" }); continue; }
    const name = fullName(s)!;
    const m = mobile10(s.phone);
    if (!m) { skipped.push({ spocId: id, name, text: "No valid 10-digit mobile" }); continue; }
    if (seen.has(m)) { skipped.push({ spocId: id, name, text: "Same mobile as another SPOC in this campaign" }); continue; }
    seen.add(m);
    ok.push({ id, clientId: s.clientId, mobile: m });
  }
  if (!ok.length) throw ApiError(400, "None of the selected contacts have a valid mobile in your list.", "NOTHING_LEFT");

  // CASPA's levels: a level whose approver is the creator is approved at once; no Level 1 → Level 2 is pending now
  const { l1, l2 } = await waChain(tenantId, uid);
  const now = new Date();
  const l1Status = !l1 ? "skipped" : l1 === uid ? "approved" : "pending";
  let l2Status = l2 === uid ? "approved" : "waiting";
  if (l1Status !== "pending" && l2Status === "waiting") l2Status = "pending";
  const final = l1Status !== "pending" && l2Status === "approved";
  const spocStatus = final ? "approved" : l1Status === "pending" ? "pending_approval1" : "pending_approval2";

  const year = now.getFullYear();
  const soFar = await prisma.campaign.count({ where: { createdAt: { gte: new Date(`${year}-01-01`) } } });
  const created = await prisma.$transaction(async (tx) => {
    const c = await tx.campaign.create({
      data: {
        tenantId,
        name: `WhatsApp · ${msg.name} · ${day} ${time}`,
        campaignNo: `CMP-${year}-${String(soFar + 1).padStart(4, "0")}`,
        channel: "WHATSAPP",
        status: final ? "SCHEDULED" : "DRAFT", // DRAFT: n8n's due list never sees it until Level 2 approves
        scheduledAt: at,
        campaignDate: new Date(`${day}T00:00:00Z`),
        campaignTime: time,
        audience: { spocIds: ok.map((o) => o.id) },
        skipAlreadyCampaigned: false,
        createdById: uid,
        waProgrammeId: msg.id,
        waTemplateId: msg.template!.id,
        messages: { create: [{ stage: "FRESH", subject: null, body: msg.template!.body }] },
      },
      select: { id: true, campaignNo: true },
    });
    // the recipients exist from now, so "already got this message" and the contact's history count them
    await tx.campaignRecipient.createMany({
      data: ok.map((o) => ({ campaignId: c.id, spocId: o.id, clientId: o.clientId, stage: "FRESH" as const, phone: o.mobile, status: "PENDING" as const })),
      skipDuplicates: true,
    });
    await tx.waCampaignApproval.create({
      data: {
        tenantId,
        campaignId: c.id,
        createdById: uid,
        scheduledAt: at,
        spocCount: ok.length,
        l1UserId: l1,
        l1Status,
        l1At: l1Status === "approved" ? now : null,
        l2UserId: l2,
        l2Status,
        l2At: l2Status === "approved" ? now : null,
        status: final ? "approved" : "pending",
        spocs: { create: ok.map((o) => ({ spocId: o.id, mobile: o.mobile, status: spocStatus })) },
      },
    });
    return c;
  });
  const names = await userNames([l1, l2]);
  res.status(201).json({
    success: true,
    data: {
      campaignId: created.id,
      campaignNo: created.campaignNo,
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
