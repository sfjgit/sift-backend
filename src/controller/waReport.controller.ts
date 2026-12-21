// File: waReport.controller.ts
// Path: src/controller/waReport.controller.ts
//
// G5 — CASPA's WhatsApp Report (view_spoc_csr_dashboard.php b2ispoc_handleWaReport, ?api=wa_report; tab + waRepOverlay):
// every WhatsApp message (sent or failed) with its result — waiting / delivered / read / replied / not delivered — the
// reply text, the failure reason, and its step for that SPOC (first message, follow-up n, retry).
//   Sent by  mine      everything I sent, whatever the dashboard filters (CASPA: a salesperson always sees all they sent)
//            contacts  "My SPOCs": every message to the SPOCs in my list (the filters + my scope), whoever sent it
//            all       admins: the SPOCs in the filters, every sender     <userId>  admins: one sender
//   filters  from / to (India days), message, result, search, campaign, template, step (every sift WhatsApp send is a
//            campaign, so CASPA's "no campaign" choice has no meaning here)
// Totals count like CASPA's cards: Delivered = delivered, read or replied; Read = read or replied.
// No Occasion filter: sift SPOCs carry no occasion.

import { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";
import { listSpocsQuery, type ListSpocsQuery } from "@/validators/client.validators";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ROW_CAP = 5000;
const IST_MS = 330 * 60_000;
const istDay = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);

export const waReportQuery = listSpocsQuery
  .omit({ sortBy: true, sortDir: true, page: true, limit: true, waSt: true, waM: true, waDf: true, waDt: true })
  .extend({
    waBy: z.string().regex(/^(mine|all|contacts|[0-9a-f-]{36})$/).optional(),
    waFrom: z.string().regex(DAY).optional(),
    waTo: z.string().regex(DAY).optional(),
    waMsg: z.string().trim().max(300).optional(),
    waRes: z.enum(["sent", "delivered", "read", "replied", "failed"]).optional(),
    waQ: z.string().trim().max(200).optional(),
    waCamp: z.string().trim().max(300).optional(),
    waTpl: z.string().trim().max(300).optional(),
    waStep: z.enum(["first", "followup", "retry"]).optional(),
    summary: z.enum(["1"]).optional(),
  });
type Q = z.infer<typeof waReportQuery>;
type State = "sent" | "delivered" | "read" | "replied" | "failed";

const blank = () => ({ messages: 0, delivered: 0, read: 0, replied: 0, failed: 0, pending: 0 });
type Tot = ReturnType<typeof blank>;
const add = (t: Tot, s: State) => {
  t.messages++;
  if (s === "failed") return void t.failed++;
  if (s === "sent") return void t.pending++;
  t.delivered++; // a read or a reply means it arrived
  if (s === "read" || s === "replied") t.read++;
  if (s === "replied") t.replied++;
};
const nameOf = (u: { firstName: string; lastName: string | null } | null | undefined) =>
  u ? [u.firstName, u.lastName].filter(Boolean).join(" ") : "";
const rawStr = (raw: Prisma.JsonValue | null | undefined, k: string) =>
  raw && typeof raw === "object" && !Array.isArray(raw) && typeof (raw as Record<string, unknown>)[k] === "string"
    ? ((raw as Record<string, unknown>)[k] as string)
    : "";

export const waReport = async (req: Request, res: Response) => {
  const q = req.validatedQuery as Q;
  const uid = req.user.id;
  const admin = !!(req.user.isSuperAdmin || req.permissions?.["outreach.read"]);
  let by = q.waBy ?? (admin ? "all" : "mine");
  if (!admin) by = by === "contacts" ? "contacts" : "mine"; // CASPA: own outreach, or "My SPOCs"
  const mineOnly = by === "mine" || by === uid;

  const time: Prisma.CampaignRecipientWhereInput[] = [];
  if (q.waFrom) time.push({ sentAt: { gte: new Date(`${q.waFrom}T00:00:00+05:30`) } });
  if (q.waTo) time.push({ sentAt: { lt: new Date(new Date(`${q.waTo}T00:00:00+05:30`).getTime() + 86_400_000) } });
  const base: Prisma.CampaignRecipientWhereInput = {
    campaign: { tenantId: req.user.tenantId, channel: "WHATSAPP", ...(mineOnly && { createdById: uid }) },
    OR: [{ sentAt: { not: null } }, { status: "FAILED" }],
    AND: time,
  };
  if (!mineOnly) base.spoc = await spocListWhere(req, { ...EMPTY_LIST_QUERY, ...q } as ListSpocsQuery);

  const recs = await prisma.campaignRecipient.findMany({
    where: base,
    take: 50_000,
    select: {
      id: true, spocId: true, phone: true, status: true, body: true, stage: true,
      sentAt: true, deliveredAt: true, openedAt: true, repliedAt: true, createdAt: true,
      spoc: { select: { firstName: true, lastName: true, designation: true, client: { select: { name: true } } } },
      campaign: {
        select: {
          id: true, campaignNo: true, name: true, createdById: true,
          createdBy: { select: { firstName: true, lastName: true } },
          waProgramme: { select: { name: true, serviceLine: true, recordType: true } },
          waTemplate: { select: { versionCode: true, audienceLabel: true } },
          messages: { where: { stage: "FRESH" }, select: { body: true }, take: 1 },
        },
      },
      events: { where: { type: { in: ["FAILED", "REPLIED"] } }, select: { type: true, at: true, raw: true }, orderBy: { at: "desc" } },
    },
  });

  type Line = {
    id: string; rawAt: string; day: string; spocId: string; name: string; designation: string; org: string; number: string;
    message: string; template: string; campaign: string; campaignId: string; bu: string; serviceLine: string; text: string;
    creatorId: string; sentBy: string; state: State; deliveredAt: Date | null; readAt: Date | null; failure: string;
    replyAt: Date | null; replyText: string; step: "first" | "followup" | "retry"; stepN: number;
  };
  const lines: Line[] = recs.map((r) => {
    const failed = r.status === "FAILED";
    const state: State = failed ? "failed" : r.repliedAt ? "replied" : r.openedAt ? "read" : r.deliveredAt ? "delivered" : "sent";
    const at = r.sentAt ?? r.createdAt;
    const fail = r.events.find((e) => e.type === "FAILED");
    const rep = r.events.find((e) => e.type === "REPLIED");
    const c = r.campaign;
    return {
      id: r.id, rawAt: at.toISOString(), day: istDay(at), spocId: r.spocId,
      name: nameOf(r.spoc), designation: r.spoc.designation ?? "", org: r.spoc.client.name,
      number: String(r.phone ?? "").replace(/\D/g, "").slice(-10),
      message: c.waProgramme?.name || c.name || "(no name)",
      template: c.waTemplate?.versionCode || c.waTemplate?.audienceLabel || "",
      campaign: c.campaignNo ? `${c.campaignNo} · ${c.name}` : c.name, campaignId: c.id,
      bu: c.waProgramme?.recordType ?? "", serviceLine: c.waProgramme?.serviceLine ?? "",
      text: r.body || c.messages[0]?.body || "",
      creatorId: c.createdById, sentBy: nameOf(c.createdBy) || "Automatic", state,
      deliveredAt: r.deliveredAt ?? r.openedAt ?? r.repliedAt ?? null, readAt: r.openedAt,
      failure: failed ? rawStr(fail?.raw, "reason") : "",
      replyAt: r.repliedAt ?? rep?.at ?? null, replyText: rawStr(rep?.raw, "text"),
      step: "first", stepN: 0,
    };
  });

  // CASPA: the step of each message for its SPOC, oldest first — the first one, then a follow-up (another message), or a
  // retry (the same message again after it failed)
  const perSpoc = new Map<string, Line[]>();
  for (const l of lines) perSpoc.set(l.spocId, [...(perSpoc.get(l.spocId) ?? []), l]);
  for (const ls of perSpoc.values()) {
    ls.sort((a, b) => a.rawAt.localeCompare(b.rawAt));
    let prev: Line | null = null;
    let fu = 0;
    for (const l of ls) {
      const same = !!prev && (l.message === prev.message || (!!l.template && l.template === prev.template));
      if (same && prev!.state === "failed") l.step = "retry";
      else if (!prev) l.step = "first";
      else (l.step = "followup"), (l.stepN = ++fu);
      prev = l;
    }
  }

  // the filter lists, from every message in the base (before the filters below)
  const count = (key: (l: Line) => string) => {
    const m = new Map<string, number>();
    for (const l of lines) {
      const k = key(l);
      if (k) m.set(k, (m.get(k) ?? 0) + 1);
    }
    return [...m].sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, n }));
  };
  const senders = new Map<string, { id: string; name: string; n: number }>();
  for (const l of lines) {
    const s = senders.get(l.creatorId) ?? { id: l.creatorId, name: l.sentBy, n: 0 };
    s.n++;
    senders.set(l.creatorId, s);
  }
  const facets = {
    messages: count((l) => l.message),
    campaigns: count((l) => l.campaign),
    templates: count((l) => l.template),
    senders: [...senders.values()].sort((a, b) => b.n - a.n),
  };

  const ql = q.waQ?.toLowerCase();
  const okRes: Record<string, State[]> = { delivered: ["delivered", "read", "replied"], read: ["read", "replied"] };
  const shown = lines
    .filter(
      (l) =>
        (by === "mine" || by === "all" || by === "contacts" || l.creatorId === by) &&
        (!q.waCamp || l.campaign === q.waCamp) &&
        (!q.waTpl || l.template === q.waTpl) &&
        (!q.waStep || l.step === q.waStep) &&
        (!q.waMsg || l.message === q.waMsg) &&
        (!q.waRes || (okRes[q.waRes] ?? [q.waRes]).includes(l.state)) &&
        (!ql || `${l.name} ${l.designation} ${l.org} ${l.number}`.toLowerCase().includes(ql)),
    )
    .sort((a, b) => b.rawAt.localeCompare(a.rawAt));

  const totals = { ...blank(), contacts: 0 };
  const who = new Set<string>();
  for (const l of shown) add(totals, l.state), who.add(l.spocId);
  totals.contacts = who.size;
  const rows = q.summary ? [] : shown.slice(0, ROW_CAP).map(({ creatorId: _c, ...l }) => l);
  res.json({
    success: true,
    data: { by, me: uid, canExport: admin, truncated: !q.summary && shown.length > ROW_CAP, totals, facets, rows },
  });
};
