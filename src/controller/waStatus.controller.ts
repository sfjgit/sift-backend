// File: waStatus.controller.ts
// Path: src/controller/waStatus.controller.ts
//
// G1 — WhatsApp Status (CASPA view_spoc_csr_dashboard.php ?api=wa_camp_counts / ?api=wa_camp_list, wxc_*):
// every SPOC in the workspace filters + scope with a 10-digit Indian mobile in Mobile 1 is in exactly one
// Contact Stage — fresh / sent / delivered / read / replied / failed — from the WhatsApp messages sent to that
// SPOC OR to the same mobile (CASPA matches wa_logged_sends by spoc id or by mobile). Plus the coverage tabs
// (clients / SPOCs / done = no fresh SPOC left / not done) and the lists behind each, with Calendly bookings
// matched by mobile. Read only. The dashboard's own WhatsApp filter is ignored here, as in CASPA.

import { personalOk } from "@/services/waPersonal.service";
import { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";
import { listSpocsQuery, type ListSpocsQuery } from "@/validators/client.validators";

export const WA_STAGES = ["fresh", "sent", "delivered", "read", "replied", "failed"] as const;
type Stage = (typeof WA_STAGES)[number];
const CAP = 2000; // CASPA WXC_LIST_CAP

/** CASPA wxc_mobile: the first valid 10-digit mobile of a Mobile 1 cell ("+91 98450 12345 / 080…" → 9845012345) */
export const wxcMobile = (raw: string | null | undefined) => {
  for (const part of String(raw ?? "").split(/[/,;]/)) {
    let d = part.replace(/\D/g, "");
    if (d.length > 10) d = d.slice(-10);
    if (/^[6-9]\d{9}$/.test(d)) return d;
  }
  return "";
};

const base = listSpocsQuery.omit({ sortBy: true, sortDir: true, page: true, limit: true, waSt: true, waM: true, waDf: true, waDt: true });
export const waCountsQuery = base.extend({ own: z.enum(["1"]).optional() });
export const waListQuery = waCountsQuery.extend({
  which: z.enum(["spocs", "institutes", "done", "notdone"]).default("spocs"),
  stage: z.enum(["all", ...WA_STAGES]).default("all"),
  meet: z.enum(["1"]).optional(),
  skipMsg: z.string().trim().max(200).optional(), // a WaProgramme id or name: leave out SPOCs it was already sent to
  page: z.coerce.number().int().min(1).default(1),
});

type Flags = {
  sent: boolean; failed: boolean; delivered: boolean; read: boolean; replied: boolean; programmes: Set<string>;
  nSent: number; nFailed: number; last: Date | null; // CASPA's "3× sent, 1 failed · last 20 Nov" line under the stage
};
const blank = (): Flags => ({ sent: false, failed: false, delivered: false, read: false, replied: false, programmes: new Set(), nSent: 0, nFailed: 0, last: null });
/** CASPA wxc_stageSql order: never messaged → replied → read → delivered → failed → sent */
const stageOf = (f: Flags | undefined): Stage =>
  !f || (!f.sent && !f.failed) ? "fresh" : f.replied ? "replied" : f.read ? "read" : f.delivered ? "delivered" : f.failed ? "failed" : "sent";

/** every WhatsApp message sent (or failed), folded per SPOC id and per mobile */
async function waLog(tenantId: string) {
  const rows = await prisma.campaignRecipient.findMany({
    where: { campaign: { tenantId, channel: "WHATSAPP" }, OR: [{ sentAt: { not: null } }, { status: "FAILED" }] },
    select: {
      spocId: true, phone: true, status: true, sentAt: true, deliveredAt: true, openedAt: true, repliedAt: true,
      spoc: { select: { phone: true } },
      campaign: { select: { waProgrammeId: true, waProgramme: { select: { name: true } } } },
    },
  });
  const bySpoc = new Map<string, Flags>();
  const byMobile = new Map<string, Flags>();
  for (const r of rows) {
    const failed = r.status === "FAILED";
    const sent = !failed && !!r.sentAt;
    const keys: [Map<string, Flags>, string][] = [[bySpoc, r.spocId]];
    const m = wxcMobile(r.phone) || wxcMobile(r.spoc.phone);
    if (m) keys.push([byMobile, m]);
    for (const [map, k] of keys) {
      const f = map.get(k) ?? blank();
      if (failed) (f.failed = true), f.nFailed++;
      if (sent) {
        f.sent = true;
        f.nSent++;
        if (!f.last || r.sentAt! > f.last) f.last = r.sentAt;
        if (r.repliedAt) f.replied = true;
        if (r.openedAt || r.repliedAt) f.read = true;
        if (r.deliveredAt || r.openedAt || r.repliedAt) f.delivered = true;
        if (r.campaign.waProgrammeId) f.programmes.add(r.campaign.waProgrammeId);
        if (r.campaign.waProgramme?.name) f.programmes.add(r.campaign.waProgramme.name.toLowerCase());
      }
      map.set(k, f);
    }
  }
  return { bySpoc, byMobile };
}
const merge = (a: Flags | undefined, b: Flags | undefined): Flags | undefined => {
  if (!a) return b;
  if (!b) return a;
  return {
    sent: a.sent || b.sent, failed: a.failed || b.failed, delivered: a.delivered || b.delivered, read: a.read || b.read,
    replied: a.replied || b.replied, programmes: new Set([...a.programmes, ...b.programmes]),
    // the same message can match by id and by mobile: the larger count, not the sum
    nSent: Math.max(a.nSent, b.nSent), nFailed: Math.max(a.nFailed, b.nFailed),
    last: !a.last ? b.last : !b.last ? a.last : a.last > b.last ? a.last : b.last,
  };
};

/** the roster: filters + scope, a WhatsApp mobile in Mobile 1, (own = CASPA spoc_by = me, sift's SPOC owner) — each with its stage */
async function roster(req: Request) {
  const q = req.validatedQuery as z.infer<typeof waListQuery>;
  const where = await spocListWhere(req, { ...EMPTY_LIST_QUERY, ...q } as ListSpocsQuery);
  const spocs = await prisma.clientSpoc.findMany({
    where: { AND: [where, { phone: { not: null } }, ...(q.own ? [{ handlerId: req.user.id }] : [])] },
    select: { id: true, clientId: true, phone: true, firstName: true, lastName: true, client: { select: { name: true } } },
  });
  const log = await waLog(req.user.tenantId);
  return spocs
    .map((s) => ({ ...s, mobile: wxcMobile(s.phone) }))
    .filter((s) => s.mobile)
    .map((s) => {
      const f = merge(log.bySpoc.get(s.id), log.byMobile.get(s.mobile));
      return {
        id: s.id, clientId: s.clientId, mobile: s.mobile, stage: stageOf(f), programmes: f?.programmes ?? new Set<string>(),
        nSent: f?.nSent ?? 0, nFailed: f?.nFailed ?? 0, last: f?.last ?? null,
        sortKey: `${s.client.name.toLowerCase()}\u0000${[s.firstName, s.lastName].filter(Boolean).join(" ").toLowerCase()}`,
        clientName: s.client.name.toLowerCase(),
      };
    });
}

export const waCounts = async (req: Request, res: Response) => {
  const rows = await roster(req);
  const stages = Object.fromEntries(WA_STAGES.map((s) => [s, 0])) as Record<Stage, number>;
  const fresh = new Map<string, number>();
  for (const r of rows) {
    stages[r.stage]++;
    fresh.set(r.clientId, (fresh.get(r.clientId) ?? 0) + (r.stage === "fresh" ? 1 : 0));
  }
  const vals = [...fresh.values()];
  res.json({
    success: true,
    data: {
      available: true,
      stages,
      coverage: { institutes: fresh.size, spocs: rows.length, done: vals.filter((n) => n === 0).length, notdone: vals.filter((n) => n > 0).length },
    },
  });
};

/** CASPA wxc_meetMap: Calendly bookings by mobile — active count, cancelled count, latest (IST) and its event */
async function meetMap(mobiles: string[]) {
  const out = new Map<string, { n: number; c: number; last: Date | null; event: string | null }>();
  if (!mobiles.length) return out;
  const rows = await prisma.calendlyBooking.findMany({
    where: { phoneLast10: { in: [...new Set(mobiles)] } },
    select: { phoneLast10: true, eventName: true, eventStatus: true, startTime: true },
    orderBy: { startTime: "desc" },
  });
  for (const r of rows) {
    const o = out.get(r.phoneLast10) ?? { n: 0, c: 0, last: r.startTime, event: r.eventName };
    if (r.eventStatus === "canceled") o.c++;
    else o.n++;
    out.set(r.phoneLast10, o);
  }
  return out;
}

const clientSel = {
  id: true, name: true,
  company: { select: { industry: { select: { label: true } }, category: { select: { label: true } } } },
  locations: { where: { isActive: true }, select: { district: true, city: true, state: true, isPrimary: true }, orderBy: { isPrimary: "desc" }, take: 1 },
} satisfies Prisma.ClientSelect;
type ClientRow = Prisma.ClientGetPayload<{ select: typeof clientSel }>;
const clientCols = (c: ClientRow | undefined) => ({
  institute: c?.name ?? "",
  instType: c?.company?.industry?.label ?? "",
  district: c?.locations[0]?.district ?? c?.locations[0]?.city ?? "",
  instState: c?.locations[0]?.state ?? "",
  category: c?.company?.category?.label ?? "",
});

/** WA Create Campaign's 🔍 More filters (CASPA): picked in the browser from the rows shown, so the same comparison here */
export const waMoreBody = z
  .object({
    q: z.string().trim().max(200), inst: z.string().max(500), cat: z.string().max(200), type: z.string().max(200), state: z.string().max(200), des: z.string().max(500),
  })
  .partial()
  .strict();

/** 🔁 Repeat daily, "All contacts of the filters": every SPOC the list would show on all its pages, in its order */
export async function waPlanIds(req: Request, more: z.infer<typeof waMoreBody> = {}): Promise<string[]> {
  const q = req.validatedQuery as z.infer<typeof waListQuery>;
  const skip = q.skipMsg?.toLowerCase();
  const rows = (await roster(req))
    .filter((r) => (q.stage === "all" || r.stage === q.stage) && !(skip && (r.programmes.has(q.skipMsg!) || r.programmes.has(skip))))
    .sort((a, b) => a.sortKey.localeCompare(b.sortKey));
  const text = more.q?.toLowerCase();
  if (!text && !more.inst && !more.cat && !more.type && !more.state && !more.des) return rows.map((r) => r.id);
  const keep = new Set<string>();
  for (let i = 0; i < rows.length; i += 5000) {
    const part = rows.slice(i, i + 5000);
    const [spocs, clients] = await Promise.all([
      prisma.clientSpoc.findMany({ where: { id: { in: part.map((r) => r.id) } }, select: { id: true, firstName: true, lastName: true, designation: true } }),
      prisma.client.findMany({ where: { id: { in: [...new Set(part.map((r) => r.clientId))] } }, select: clientSel }),
    ]);
    const sp = new Map(spocs.map((s) => [s.id, s]));
    const cl = new Map(clients.map((c) => [c.id, clientCols(c)]));
    for (const r of part) {
      const s = sp.get(r.id);
      const c = cl.get(r.clientId);
      if (!s || !c) continue;
      const same = (want: string | undefined, v: string) => !want || v.trim() === want;
      if (!same(more.inst, c.institute) || !same(more.cat, c.category) || !same(more.type, c.instType) || !same(more.state, c.instState) || !same(more.des, s.designation ?? "")) continue;
      if (text && ![[s.firstName, s.lastName].filter(Boolean).join(" "), c.institute, r.mobile, s.designation, c.district].some((v) => (v ?? "").toLowerCase().includes(text))) continue;
      keep.add(r.id);
    }
  }
  return rows.filter((r) => keep.has(r.id)).map((r) => r.id);
}

export const waList = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof waListQuery>;
  let rows = await roster(req);
  if (q.meet) {
    const booked = new Set((await prisma.calendlyBooking.findMany({ select: { phoneLast10: true }, distinct: ["phoneLast10"] })).map((b) => b.phoneLast10));
    rows = rows.filter((r) => booked.has(r.mobile));
  }
  const out = { which: q.which, stage: q.stage, page: q.page, cap: CAP, truncated: false, rows: [] as unknown[] };

  if (q.which === "spocs") {
    const skip = q.skipMsg?.toLowerCase();
    if (skip) rows = rows.filter((r) => !r.programmes.has(q.skipMsg!) && !r.programmes.has(skip));
    if (q.stage !== "all") rows = rows.filter((r) => r.stage === q.stage);
    const byId = new Map(rows.map((r) => [r.id, r]));
    // CASPA sorts by institute, then name
    const ids = rows.sort((a, b) => a.sortKey.localeCompare(b.sortKey)).slice((q.page - 1) * CAP, q.page * CAP + 1);
    out.truncated = ids.length > CAP;
    const page = ids.slice(0, CAP).map((x) => x.id);
    const spocs = await prisma.clientSpoc.findMany({
      where: { id: { in: page } },
      select: {
        id: true, firstName: true, lastName: true, designation: true, state: true, clientId: true, client: { select: clientSel },
        handler: { select: { firstName: true, lastName: true } }, phone: true, serviceLine: { select: { code: true } },
      },
    });
    const sp = new Map(spocs.map((s) => [s.id, s]));
    const personal = await personalOk(req.user.tenantId, spocs); // SL13: false = office / company / shared number
    const meets = await meetMap(page.map((id) => byId.get(id)!.mobile));
    out.rows = page.map((id) => {
      const s = sp.get(id)!;
      const r = byId.get(id)!;
      const m = meets.get(r.mobile);
      return {
        id, clientId: s.clientId, ...clientCols(s.client), name: [s.firstName, s.lastName].filter(Boolean).join(" "), designation: s.designation ?? "",
        spocBy: [s.handler.firstName, s.handler.lastName].filter(Boolean).join(" "),
        mobile: r.mobile, sState: s.state ?? "", stage: r.stage, nSent: r.nSent, nFailed: r.nFailed, lastAt: r.last, meet: m?.n ?? 0, meetC: m?.c ?? 0, meetAt: m?.last ?? null, meetEv: m?.event ?? null,
        personal: personal.get(id) ?? true,
        sl: s.serviceLine?.code ?? null, // SL12: whose titles come first in the auto-pick
      };
    });
  } else {
    const per = new Map<string, { name: string; n: number; fresh: number; delivered: number; replied: number; failed: number }>();
    for (const r of rows) {
      const c = per.get(r.clientId) ?? { name: r.clientName, n: 0, fresh: 0, delivered: 0, replied: 0, failed: 0 };
      c.n++;
      if (r.stage === "fresh") c.fresh++;
      if (r.stage === "delivered" || r.stage === "read" || r.stage === "replied") c.delivered++;
      if (r.stage === "replied") c.replied++;
      if (r.stage === "failed") c.failed++;
      per.set(r.clientId, c);
    }
    const keep = [...per].filter(([, c]) => (q.which === "done" ? c.fresh === 0 : q.which === "notdone" ? c.fresh > 0 : true));
    const ids = keep.sort((a, b) => a[1].name.localeCompare(b[1].name)).slice((q.page - 1) * CAP, q.page * CAP + 1);
    out.truncated = ids.length > CAP;
    const page = ids.slice(0, CAP).map(([id]) => id);
    const cl = new Map((await prisma.client.findMany({ where: { id: { in: page } }, select: clientSel })).map((c) => [c.id, c]));
    const pm = new Map(keep);
    out.rows = page.map((id) => {
      const c = pm.get(id)!;
      return { cid: id, ...clientCols(cl.get(id)), n: c.n, fresh: c.fresh, messaged: c.n - c.fresh, delivered: c.delivered, replied: c.replied, failed: c.failed };
    });
  }
  res.json({ success: true, data: out });
};
