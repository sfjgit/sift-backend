// File: waEmailBridge.service.ts
// Path: src/services/waEmailBridge.service.ts
//
// CASPA waem_bridge (view_spoc_csr_dashboard.php, 9–16 Dec 2026): when an e-mail campaign is submitted for approval,
// a WhatsApp campaign is made from it ("e-mail-born", CASPA WAEM-…) — EVERY SPOC of the e-mail campaign with a valid
// 10-digit mobile, one campaign (no split, no cap), the first approved WhatsApp message of its service line, scheduled
// at the e-mail campaign's date and time (else 2 days ahead). ONE level: either WAEM approver (CASPA user 1 Siva,
// 4287 Harshida — found here by their CASPA ids) approves or rejects it. Its Campaign stays DRAFT until approved.
// A failure here never stops the e-mail approval (CASPA: "email campaign unaffected").

import prisma from "@/utils/prisma/client";
import { mobile10, offeredWaMessages } from "@/controller/whatsapp.controller";

/** CASPA wapc_waemApprovers(): array(1, 4287) — their sift accounts, by CASPA id */
export const WAEM_CASPA_IDS = [1, 4287];
export async function waemApprovers(tenantId: string) {
  const us = await prisma.user.findMany({
    where: { tenantId, legacyCaspaId: { in: WAEM_CASPA_IDS }, isActive: true },
    select: { id: true, firstName: true, lastName: true },
    orderBy: { legacyCaspaId: "asc" },
  });
  return us.map((u) => ({ id: u.id, name: [u.firstName, u.lastName].filter(Boolean).join(" ") }));
}

export type WaemResult =
  | { created: true; campaignId: string; contacts: number; skippedNoMobile: number; message: string; scheduledAt: Date }
  | { exists: true }
  | { skipped: string };

export async function waemBridge(opts: {
  tenantId: string;
  emailCampaignId: string;
  spocIds: string[];
  serviceLine: string;
  createdById: string;
}): Promise<WaemResult> {
  try {
    const { tenantId, emailCampaignId, createdById } = opts;
    if (await prisma.waCampaignApproval.findFirst({ where: { emailCampaignId }, select: { id: true } })) return { exists: true };
    const email = await prisma.campaign.findUnique({
      where: { id: emailCampaignId },
      select: { name: true, campaignNo: true, campaignDate: true, campaignTime: true },
    });
    if (!email) return { skipped: "No email campaign found" };
    const ids = [...new Set(opts.spocIds)];
    if (!ids.length) return { skipped: "No SPOCs in the email campaign" };
    const approvers = await waemApprovers(tenantId);
    if (!approvers.length) return { skipped: "No WhatsApp approver for e-mail campaigns" };

    // the message: the service line's approved one, else one for every list, else the first offered
    const msgs = await offeredWaMessages(tenantId);
    const sl = opts.serviceLine.toLowerCase();
    const msg =
      msgs.find((m) => (m.category ?? "").toLowerCase() === sl || (m.serviceLine ?? "").toLowerCase() === sl) ??
      msgs.find((m) => (m.category ?? "").toUpperCase() === "ALL") ??
      msgs[0];
    if (!msg) return { skipped: "No approved WhatsApp message to send" };

    const spocs = await prisma.clientSpoc.findMany({ where: { id: { in: ids } }, select: { id: true, clientId: true, phone: true } });
    const seen = new Set<string>();
    const ok: { id: string; clientId: string; mobile: string }[] = [];
    for (const s of spocs) {
      const m = mobile10(s.phone);
      if (!m || seen.has(m)) continue;
      seen.add(m);
      ok.push({ id: s.id, clientId: s.clientId, mobile: m });
    }
    if (!ok.length) return { skipped: "None of the campaign SPOCs have a valid mobile" };

    const day = email.campaignDate ? email.campaignDate.toISOString().slice(0, 10) : null;
    const at = day
      ? new Date(`${day}T${(email.campaignTime || "10:00").slice(0, 5)}:00+05:30`)
      : new Date(Date.now() + 2 * 86_400_000);
    const year = new Date().getFullYear();
    const soFar = await prisma.campaign.count({ where: { createdAt: { gte: new Date(`${year}-01-01`) } } });
    const c = await prisma.$transaction(async (tx) => {
      const c = await tx.campaign.create({
        data: {
          tenantId,
          name: `WAEM · ${email.campaignNo ?? email.name}`,
          campaignNo: `CMP-${year}-${String(soFar + 1).padStart(4, "0")}`,
          channel: "WHATSAPP",
          status: "DRAFT",
          scheduledAt: at,
          campaignDate: day ? new Date(`${day}T00:00:00Z`) : null,
          campaignTime: email.campaignTime,
          audience: { spocIds: ok.map((o) => o.id), fromEmailCampaignId: emailCampaignId },
          skipAlreadyCampaigned: false,
          createdById,
          waProgrammeId: msg.id,
          waTemplateId: msg.template!.id,
          messages: { create: [{ stage: "FRESH", subject: null, body: msg.template!.body }] },
        },
        select: { id: true },
      });
      await tx.campaignRecipient.createMany({
        data: ok.map((o) => ({ campaignId: c.id, spocId: o.id, clientId: o.clientId, stage: "FRESH" as const, phone: o.mobile, status: "PENDING" as const })),
        skipDuplicates: true,
      });
      await tx.waCampaignApproval.create({
        data: {
          tenantId,
          campaignId: c.id,
          source: "email",
          emailCampaignId,
          createdById,
          scheduledAt: at,
          spocCount: ok.length,
          l1Status: "skipped",
          l2UserId: approvers[0]!.id, // either WAEM approver may decide; the one who does is recorded
          l2Status: "pending",
          status: "pending",
          spocs: { create: ok.map((o) => ({ spocId: o.id, mobile: o.mobile, status: "pending_approval2" })) },
        },
      });
      return c;
    });
    return { created: true, campaignId: c.id, contacts: ok.length, skippedNoMobile: ids.length - ok.length, message: msg.name, scheduledAt: at };
  } catch (e) {
    console.error("waemBridge:", e);
    return { skipped: "WhatsApp campaign was not created (email campaign unaffected)" };
  }
}
