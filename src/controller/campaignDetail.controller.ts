import type { Request, Response } from "express";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";
import { spocScopeWhere } from "@/services/scope.service";
import { ApiError, notFound } from "@/utils/httpError";

/**
 * CASPA 📣 Campaign detail (view_spoc_csr_dashboard.php b2ispoc_handleCampaignDetail, cpdOverlay):
 * the campaign's facts, the message of every stage (template, else a mail as sent), every link
 * in it (web / meeting / email / phone / unsubscribe, which stages), the results, and the SPOCs
 * it went to. Open to admins / outreach readers, its creator, and anyone whose SPOCs it reached
 * (CASPA b2ispoc_cpdAllowed) — they see only their own SPOCs in the list.
 * Per-link clicks: CASPA has no click URLs (its click tables don't exist and the status column is
 * empty), so clicks are the campaign's total only.
 */
const LABEL: Record<string, string> = { FRESH: "First Contact", FU1: "Follow-up 1", FU2: "Follow-up 2", FU3: "Follow-up 3", FU4: "Follow-up 4", FU5: "Follow-up 5" };
const ORDER = ["FRESH", "FU1", "FU2", "FU3", "FU4", "FU5"];
const person = (u: { firstName: string; lastName: string | null } | null) => (u ? `${u.firstName} ${u.lastName ?? ""}`.trim() : null);

/** CASPA b2ispoc_cpdLinks: <a href> first, then bare URLs */
const linksOf = (body: string) => {
  const out: [string, string][] = [];
  const seen = new Set<string>();
  for (const m of body.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const url = m[1]!.trim();
    if (!seen.has(url)) { seen.add(url); out.push([url, m[2]!.replace(/<[^>]+>/g, "").trim()]); }
  }
  // CASPA's mail text keeps buttons as "[Button: Know More | https://…]"
  for (const m of body.matchAll(/\[Button:\s*([^|\]]*?)\s*\|\s*([^\]\s]+)\s*\]/gi)) {
    const url = m[2]!.trim();
    if (!seen.has(url)) { seen.add(url); out.push([url, m[1]!.trim()]); }
  }
  const text = body.replace(/<a\b[\s\S]*?<\/a>/gi, " ").replace(/\[Button:[^\]]*\]/gi, " ");
  for (const m of text.matchAll(/(?:https?:\/\/|www\.)[^\s"'<>)\]]+/gi)) {
    const url = m[0].replace(/[.,;:]+$/, "");
    if (!seen.has(url)) { seen.add(url); out.push([url, ""]); }
  }
  return out;
};
const kindOf = (url: string, text: string) =>
  /^mailto:/i.test(url) ? "email"
  : /^tel:/i.test(url) ? "phone"
  : /unsubscribe/i.test(url) || /unsubscribe/i.test(text) ? "unsubscribe"
  : /calendly\.com|cal\.com|meet\.google|zoom\.us|teams\.microsoft/i.test(url) ? "meeting"
  : "web";

export const campaignDetail = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const c = await prisma.campaign.findFirst({
    where: { id, tenantId: req.user.tenantId },
    select: {
      id: true, name: true, campaignNo: true, channel: true, status: true, scheduledAt: true, dispatchedAt: true, createdAt: true, createdById: true,
      createdBy: { select: { firstName: true, lastName: true } },
      template: { select: { name: true } },
      waProgramme: { select: { name: true, category: true, serviceLine: true } },
      waTemplate: { select: { versionCode: true, audienceLabel: true, bodyText: true } },
      messages: { select: { stage: true, subject: true, body: true } },
    },
  });
  if (!c) throw notFound("Campaign");
  const mine = await spocListWhere(req, EMPTY_LIST_QUERY);
  const wide = req.user.isSuperAdmin || !!req.permissions?.["outreach.read"] || c.createdById === req.user.id;
  if (!wide) {
    const touches = await prisma.campaignRecipient.findFirst({ where: { campaignId: id, spoc: mine }, select: { id: true } });
    if (!touches) throw ApiError(403, "This campaign is not visible to you.", "FORBIDDEN");
  }
  // ?mine=1 — Campaign History's list: only the SPOCs in the asker's scope, the same rule its numbers use
  const onlyMine = req.query.mine === "1";
  const scopeR = onlyMine ? { spoc: await spocScopeWhere(req.user, req.scope!) } : wide ? {} : { spoc: mine };

  const [byStatus, opened, replied, spocs, senders, range, clicks, recips] = await Promise.all([
    prisma.campaignRecipient.groupBy({ by: ["stage", "status"], where: { campaignId: id }, _count: { _all: true } }),
    prisma.campaignRecipient.groupBy({ by: ["stage"], where: { campaignId: id, openedAt: { not: null } }, _count: { _all: true } }),
    prisma.campaignRecipient.groupBy({ by: ["stage"], where: { campaignId: id, repliedAt: { not: null } }, _count: { _all: true } }),
    prisma.campaignRecipient.groupBy({ by: ["spocId"], where: { campaignId: id } }),
    prisma.campaignRecipient.groupBy({ by: ["senderEmail"], where: { campaignId: id, senderEmail: { not: null } } }),
    prisma.campaignRecipient.aggregate({ where: { campaignId: id, sentAt: { not: null } }, _min: { sentAt: true }, _max: { sentAt: true } }),
    prisma.messageEvent.count({ where: { type: "CLICKED", recipient: { campaignId: id } } }),
    prisma.campaignRecipient.findMany({
      where: { campaignId: id, ...scopeR },
      select: {
        id: true, stage: true, status: true, email: true, phone: true, subject: true, body: true, sentAt: true, openedAt: true, repliedAt: true,
        spoc: { select: { id: true, firstName: true, lastName: true, designation: true, client: { select: { id: true, name: true } } } },
      },
      orderBy: [{ spoc: { client: { name: "asc" } } }, { spoc: { firstName: "asc" } }, { stage: "asc" }],
      take: 3001,
    }),
  ]);

  // results per stage + all stages (CASPA whole-campaign results)
  const blank = () => ({ rows: 0, pending: 0, sent: 0, delivered: 0, opened: 0, clicked: 0, replied: 0, bounced: 0, failed: 0, unsub: 0 });
  const per = new Map<string, ReturnType<typeof blank>>();
  const get = (s: string) => per.get(s) ?? (per.set(s, blank()), per.get(s)!);
  for (const g of byStatus) {
    const t = get(g.stage);
    const n = g._count._all;
    t.rows += n;
    if (g.status === "PENDING" || g.status === "QUEUED") t.pending += n;
    else t.sent += n;
    if (["DELIVERED", "OPENED", "CLICKED", "REPLIED"].includes(g.status)) t.delivered += n;
    if (g.status === "CLICKED") t.clicked += n;
    if (g.status === "BOUNCED") t.bounced += n;
    if (g.status === "FAILED") t.failed += n;
    if (g.status === "UNSUBSCRIBED") t.unsub += n;
  }
  for (const g of opened) get(g.stage).opened = g._count._all;
  for (const g of replied) get(g.stage).replied = g._count._all;
  const all = blank();
  for (const t of per.values()) for (const k of Object.keys(all) as (keyof typeof all)[]) all[k] += t[k];

  // the message of every stage: the template the campaign holds, else a mail as it went out
  let source: "template" | "sent_mail" | "" = "";
  let stages: { stage: string; label: string; subject: string; body: string }[] = [];
  if (c.channel === "WHATSAPP" && c.waTemplate?.bodyText) {
    stages = [{ stage: "FRESH", label: "WhatsApp message", subject: "", body: c.waTemplate.bodyText }];
    source = "template";
  } else if (c.messages.length) {
    stages = [...c.messages].sort((a, b) => ORDER.indexOf(a.stage) - ORDER.indexOf(b.stage)).map((m) => ({ stage: m.stage, label: LABEL[m.stage]!, subject: m.subject ?? "", body: m.body }));
    source = "template";
  } else {
    for (const st of ORDER) {
      const r = recips.find((x) => x.stage === st && (x.body || x.subject));
      if (r) stages.push({ stage: st, label: c.channel === "WHATSAPP" ? "WhatsApp message" : LABEL[st]!, subject: r.subject ?? "", body: r.body ?? "" });
    }
    if (stages.length) source = "sent_mail";
  }
  const links = new Map<string, { url: string; text: string; kind: string; stages: string[] }>();
  for (const s of stages)
    for (const [url, text] of linksOf(s.body)) {
      const l = links.get(url) ?? (links.set(url, { url, text, kind: kindOf(url, text), stages: [] }), links.get(url)!);
      if (!l.text && text) l.text = text;
      if (!l.stages.includes(s.label)) l.stages.push(s.label);
    }

  res.json({
    success: true,
    data: {
      id: c.id,
      name: c.name,
      meta: {
        no: c.campaignNo, channel: c.channel, status: c.status, scheduledAt: c.scheduledAt, dispatchedAt: c.dispatchedAt,
        firstSent: range._min.sentAt, lastSent: range._max.sentAt, createdBy: person(c.createdBy), createdAt: c.createdAt,
        template: c.template?.name ?? (c.waTemplate ? `${c.waTemplate.versionCode ?? ""} ${c.waTemplate.audienceLabel ?? ""}`.trim() || null : null),
        programme: c.waProgramme?.name ?? null, category: c.waProgramme?.category ?? null, serviceLine: c.waProgramme?.serviceLine ?? null,
        senders: senders.map((s) => s.senderEmail).filter(Boolean),
        spocs: spocs.length,
      },
      totals: { ...all, clickEvents: clicks },
      byStage: ORDER.filter((s) => per.has(s)).map((s) => ({ stage: s, label: LABEL[s], ...per.get(s)! })),
      stages,
      source,
      links: [...links.values()],
      scope: wide && !onlyMine ? "all" : "mine",
      truncated: recips.length > 3000,
      recipients: recips.slice(0, 3000).map((r) => ({
        id: r.id, stage: r.stage, status: r.status, email: r.email, phone: r.phone, sentAt: r.sentAt, openedAt: r.openedAt, repliedAt: r.repliedAt,
        spoc: { id: r.spoc.id, name: `${r.spoc.firstName} ${r.spoc.lastName ?? ""}`.trim(), designation: r.spoc.designation },
        client: r.spoc.client,
      })),
    },
  });
};

/**
 * CASPA 📄 openCampaignTemplate (?api=campaign_content&spoc_id=&campaign=) → tplPreviewOverlay:
 * the mail of every stage as it went to ONE SPOC, else the campaign's own text, else its template.
 * Same visibility as the detail; a non-wide user may open only their own SPOCs' mails.
 */
export const campaignContent = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const spocId = typeof req.query.spocId === "string" && req.query.spocId ? req.query.spocId : null;
  if (spocId && !/^[0-9a-f-]{36}$/i.test(spocId)) throw ApiError(400, "Bad SPOC id", "BAD_REQUEST");
  const c = await prisma.campaign.findFirst({
    where: { id, tenantId: req.user.tenantId },
    select: {
      id: true, name: true, channel: true, createdById: true, audience: true,
      template: { select: { name: true, messages: { select: { stage: true, subject: true, body: true } } } },
      waTemplate: { select: { versionCode: true, bodyText: true } },
      messages: { select: { stage: true, subject: true, body: true } },
    },
  });
  if (!c) throw notFound("Campaign");
  const wide = req.user.isSuperAdmin || !!req.permissions?.["outreach.read"] || c.createdById === req.user.id;
  if (!wide) {
    const mine = await spocListWhere(req, EMPTY_LIST_QUERY);
    const touches = await prisma.campaignRecipient.findFirst({
      where: { campaignId: id, spoc: { AND: [mine, ...(spocId ? [{ id: spocId }] : [])] } },
      select: { id: true },
    });
    if (!touches) throw ApiError(403, "This mail is not visible to you.", "FORBIDDEN");
  }
  const label = (st: string) => (c.channel === "WHATSAPP" ? "WhatsApp message" : LABEL[st]!);
  const sorted = <T extends { stage: string }>(xs: T[]) => [...xs].sort((a, b) => ORDER.indexOf(a.stage) - ORDER.indexOf(b.stage));
  type Stage = { stage: string; label: string; subject: string; body: string };
  let stages: Stage[] = [];
  let source: "spoc" | "campaign" | "template" | "" = "";
  let spoc: { id: string; name: string; email: string | null } | null = null;
  // BG21: this SPOC's own fresh mail can be reviewed until it goes
  let review: { status: string | null; by: string | null; at: Date | null; canReview: boolean } | null = null;
  if (spocId) {
    const fr = await prisma.campaignRecipient.findFirst({
      where: { campaignId: id, spocId, stage: "FRESH" },
      select: { status: true, sentAt: true, subject: true, body: true, fmReviewStatus: true, fmReviewedById: true, fmReviewedAt: true },
    });
    if (fr && (fr.body || fr.fmReviewStatus)) {
      const by = fr.fmReviewedById
        ? await prisma.user.findUnique({ where: { id: fr.fmReviewedById }, select: { firstName: true, lastName: true } })
        : null;
      review = {
        status: fr.fmReviewStatus,
        by: by ? [by.firstName, by.lastName].filter(Boolean).join(" ") : null,
        at: fr.fmReviewedAt,
        canReview: fr.status === "PENDING" && !fr.sentAt,
      };
    }
    const rows = await prisma.campaignRecipient.findMany({
      where: { campaignId: id, spocId, OR: [{ body: { not: null } }, { subject: { not: null } }] },
      select: { stage: true, subject: true, body: true, email: true, sentAt: true, spoc: { select: { firstName: true, lastName: true, email: true } } },
      orderBy: { sentAt: "desc" },
    });
    const seen = new Set<string>();
    for (const r of sorted(rows)) {
      if (seen.has(r.stage)) continue;
      seen.add(r.stage);
      stages.push({ stage: r.stage, label: label(r.stage), subject: r.subject ?? "", body: r.body ?? "" });
    }
    if (stages.length) source = "spoc";
    const s = rows[0]?.spoc ?? (await prisma.clientSpoc.findUnique({ where: { id: spocId }, select: { firstName: true, lastName: true, email: true } }));
    if (s) spoc = { id: spocId, name: `${s.firstName} ${s.lastName ?? ""}`.trim(), email: rows[0]?.email ?? s.email };
  }
  if (!stages.length && c.channel === "WHATSAPP" && c.waTemplate?.bodyText) {
    stages = [{ stage: "FRESH", label: label("FRESH"), subject: "", body: c.waTemplate.bodyText }];
    source = "template";
  } else if (!stages.length && c.messages.length) {
    stages = sorted(c.messages).map((m) => ({ stage: m.stage, label: label(m.stage), subject: m.subject ?? "", body: m.body }));
    source = "campaign";
  } else if (!stages.length && c.template?.messages.length) {
    stages = sorted(c.template.messages).map((m) => ({ stage: m.stage, label: label(m.stage), subject: m.subject ?? "", body: m.body }));
    source = "template";
  }
  const caspa = ((c.audience ?? {}) as { caspa?: { templateName?: string; templateType?: string } }).caspa;
  res.json({
    success: true,
    data: {
      campaign: { id: c.id, name: c.name, channel: c.channel },
      spoc,
      templateName: c.template?.name ?? caspa?.templateName ?? c.waTemplate?.versionCode ?? null,
      templateType: caspa?.templateType ?? null,
      source,
      stages,
      review,
    },
  });
};

// ── POST /campaigns/:id/fresh-review  {spocId, action: approve | reject} — BG21, CASPA campaign_template_review
// Approve marks this SPOC's own fresh mail as reviewed; reject clears it, so it is not sent. Not once it has gone.
export const freshReviewBody = z.object({ spocId: z.string().uuid(), action: z.enum(["approve", "reject"]) });

export const freshReview = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const b = req.validatedBody as z.infer<typeof freshReviewBody>;
  const c = await prisma.campaign.findFirst({ where: { id, tenantId: req.user.tenantId }, select: { createdById: true } });
  if (!c) throw notFound("Campaign");
  const wide = req.user.isSuperAdmin || !!req.permissions?.["outreach.read"] || c.createdById === req.user.id;
  if (!wide) {
    const mine = await spocListWhere(req, EMPTY_LIST_QUERY);
    if (!(await prisma.clientSpoc.count({ where: { AND: [mine, { id: b.spocId }] } }))) throw ApiError(403, "This SPOC is not in your scope.", "FORBIDDEN");
  }
  const fr = await prisma.campaignRecipient.findFirst({
    where: { campaignId: id, spocId: b.spocId, stage: "FRESH" },
    select: { id: true, status: true, sentAt: true, subject: true, body: true },
  });
  if (!fr) throw ApiError(404, "Campaign not found for this SPOC", "NOT_FOUND");
  if (fr.status !== "PENDING" || fr.sentAt) throw ApiError(409, "This fresh mail has already been sent, so it can no longer be changed", "ALREADY_SENT");
  if (b.action === "approve" && (!(fr.subject ?? "").trim() || !(fr.body ?? "").replace(/<[^>]*>/g, "").trim()))
    throw ApiError(400, "There is no fresh mail to approve", "NO_MAIL");
  await prisma.campaignRecipient.update({
    where: { id: fr.id },
    data: {
      fmReviewStatus: b.action === "approve" ? "approved" : "rejected",
      fmReviewedById: req.user.id,
      fmReviewedAt: new Date(),
      ...(b.action === "reject" && { subject: null, body: null }),
    },
  });
  res.json({ success: true, data: { status: b.action === "approve" ? "approved" : "rejected" } });
};
