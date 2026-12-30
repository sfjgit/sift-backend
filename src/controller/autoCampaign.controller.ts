// File: autoCampaign.controller.ts
// Path: src/controller/autoCampaign.controller.ts
//
// F4 — ⚡ Auto-Campaign (CASPA view_spoc_csr_dashboard.php "PRE CAMPAIGN AUTOMATION": ?api=precamp_select,
// precamp_csr_overview, precamp_info, precamp_report, and the page's Auto create & assign + auto-pilot).
//   1 · Select & generate   pick clients of the chosen size bands, 2 SPOCs each (with an e-mail and a 10-digit
//                           mobile), shared out between the sales people — each one's daily quota, oldest-templated
//                           clients first, nobody templated today — then queue their personalised mails (F3).
//   2 · Generated templates the mails Auto-Campaign wrote on a day (sales person, SPOC By, assigned or not).
//   3/4 · Create & assign   one campaign per sales person from those mails (≤ 50 each), one approval level.
//   5 · Daily report        per day × sales person: picked, written, skipped, assigned.
//   Auto-pilot              every working day from the set time: pick → write → create & assign, on its own.
// Settings (bands, people, quotas, model, auto-pilot) live in AutoCampaignConfig — CASPA had them in code.

import { Request } from "express";
import { Response } from "express";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { ApiError } from "@/utils/httpError";
import { loggers } from "@/utils/logger";
import { runInTenant } from "@/utils/prisma/tenant";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";
import { assignCampaign } from "@/controller/campaignAssign.controller";
import { PTPL_MODELS } from "@/services/ai/personalMail.service";
import { listSpocsQuery, type ListSpocsQuery } from "@/validators/client.validators";

const SOURCE = "auto-campaign";
const CAMPAIGN_SOURCE = "Auto-Campaign";
const MAX_PER_CAMPAIGN = 50;

const istNow = () => new Date(Date.now() + 5.5 * 3600e3);
const istToday = () => istNow().toISOString().slice(0, 10);
const dayStart = (ymd: string) => new Date(`${ymd}T00:00:00+05:30`);
const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const norm = (v: string) => v.toLowerCase().replace(/\s+/g, "");
const fullName = (u: { firstName: string; lastName: string | null }) => [u.firstName, u.lastName].filter(Boolean).join(" ");
const isAdmin = (req: Request) => req.user.isSuperAdmin || !!req.permissions?.["outreach.manage"] || req.user.caspaUserType === 35;
/** CASPA desIsPriority: head / director / GM, lead / senior manager / DGM / AGM, C-suite / committee, VP */
const priorityDesig = (d: string | null) =>
  /\bhead\b|\bdirector\b|general manager|\bgm\b|deputy general manager|assistant general manager|\bdgm\b|\bagm\b|chief manager|deputy head|senior manager|sr\.? manager|program(me)? manager|\blead\b|chief [a-z&,\s]*officer|\bc[a-z]o\b|committee|chairman|chairperson|vice[- ]president|\bvp\b|\bsvp\b|\bavp\b/i.test(
    d ?? "",
  );
const digits = (p: string | null) => (p ?? "").replace(/\D/g, "");

async function config(tenantId: string) {
  return (
    (await prisma.autoCampaignConfig.findUnique({ where: { tenantId } })) ??
    (await prisma.autoCampaignConfig.create({ data: { tenantId, categories: [], salesUserIds: [] } }))
  );
}

// ── settings
export const getConfig = async (req: Request, res: Response) => {
  const c = await config(req.user.tenantId);
  const users = await prisma.user.findMany({
    where: { id: { in: [...c.salesUserIds, ...(c.autopilotBy ? [c.autopilotBy] : [])] } },
    select: { id: true, firstName: true, lastName: true },
  });
  const nm = new Map(users.map((u) => [u.id, fullName(u)]));
  res.json({
    success: true,
    data: { ...c, sales: c.salesUserIds.map((id) => ({ id, name: nm.get(id) ?? id })), autopilotByName: c.autopilotBy ? (nm.get(c.autopilotBy) ?? null) : null, canEdit: isAdmin(req) },
  });
};
export const configBody = z.object({
  categories: z.array(z.string().trim().min(1).max(80)).max(40).optional(),
  salesUserIds: z.array(z.string().uuid()).max(100).optional(),
  perSales: z.number().int().min(1).max(50).optional(),
  totalCap: z.number().int().min(0).max(2000).optional(),
  perClient: z.number().int().min(1).max(10).optional(),
  model: z.string().max(60).optional(),
  autopilot: z.boolean().optional(),
  autopilotAt: z.string().regex(/^\d{2}:\d{2}$/).optional(),
});
export const putConfig = async (req: Request, res: Response) => {
  if (!isAdmin(req)) throw ApiError(403, "Only an admin can change Auto-Campaign", "FORBIDDEN");
  const b = req.validatedBody as z.infer<typeof configBody>;
  if (b.model && !PTPL_MODELS[b.model]) throw ApiError(400, "Unknown model", "BAD_MODEL");
  await config(req.user.tenantId);
  const data: Record<string, unknown> = { updatedById: req.user.id };
  for (const [k, v] of Object.entries(b)) if (v !== undefined) data[k] = v;
  // the auto-pilot runs with the key and sender mailboxes of whoever switched it on
  if (b.autopilot === true) {
    const key = await prisma.userAiKey.findUnique({ where: { userId: req.user.id }, select: { userId: true } });
    if (!key) throw ApiError(400, "The auto-pilot writes with your own Claude key — add it first (🔑 My Claude key)", "NO_KEY");
    data.autopilotBy = req.user.id;
  }
  await prisma.autoCampaignConfig.update({ where: { tenantId: req.user.tenantId }, data });
  return getConfig(req, res);
};

// ── 1. select (precamp_select)
type Pick = {
  salesId: string;
  sales: string;
  clientId: string;
  client: string;
  category: string;
  last: string | null;
  spocId: string;
  name: string;
  designation: string | null;
  email: string;
  phone: string | null;
  phone2: string | null;
  spocBy: string | null;
  assignSales: string;
};
export const selectQuery = listSpocsQuery.omit({ sortBy: true, sortDir: true, page: true, limit: true });

/** CASPA's pick for the person behind req; `asAdmin` = every configured sales person */
export async function selectPicks(req: Request, q: Partial<ListSpocsQuery>, asAdmin: boolean) {
  const tenantId = req.user.tenantId;
  const c = await config(tenantId);
  const bands = [...new Set(c.categories.map(norm))].filter(Boolean);
  const out = {
    rows: [] as Pick[],
    people: [] as { id: string; name: string; n: number; written: number; clients: number; withSpoc: number; spocs: number; why: string }[],
    clientsFound: 0,
    perSales: 0,
    perClient: c.perClient,
    categories: c.categories,
    filtered: false,
  };
  if (!bands.length) return out;

  // the clients: CSR, in one of the bands (company category or CASPA's CSR category text)
  const clients = await prisma.client.findMany({
    where: { deletedAt: null, isCsr: true },
    select: {
      id: true,
      name: true,
      company: { select: { category: { select: { label: true } } } },
      csr: { select: { caspaCsrCategory: true } },
      assignments: { where: { endedAt: null, role: "SALES" }, select: { userId: true } },
    },
  });
  // the label that matched a band is the one shown
  const inBand = clients
    .map((x) => ({ ...x, cat: [x.company?.category?.label, x.csr?.caspaCsrCategory].find((v) => v && bands.some((b) => norm(v).includes(b))) ?? "" }))
    .filter((x) => x.cat);

  // one person, several logins (same full name, as CASPA's alias list): all count as the configured one
  const salesIds = c.salesUserIds;
  const users = await prisma.user.findMany({ select: { id: true, firstName: true, lastName: true } });
  const nameOf = new Map(users.map((u) => [u.id, fullName(u)]));
  const alias = new Map<string, string>();
  for (const sid of salesIds) {
    const n = norm(nameOf.get(sid) ?? "");
    for (const u of users) if (u.id !== sid && n && norm(fullName(u)) === n) alias.set(u.id, sid);
  }
  const me = req.user.id;
  const scoped = asAdmin ? inBand : inBand.filter((x) => x.assignments.some((a) => a.userId === me));
  const list = scoped.map((x) => ({
    id: x.id,
    name: x.name,
    cat: x.cat,
    sales: [...new Set(x.assignments.map((a) => alias.get(a.userId) ?? a.userId))],
    last: null as Date | null,
    spocs: [] as { id: string; name: string; des: string | null; email: string; m1: string | null; m2: string | null; by: string | null; rank: number }[],
  }));
  out.clientsFound = list.length;
  if (!list.length) return out;
  const ids = list.map((x) => x.id);

  // when each client was last templated, and who already has mails written today
  const today = dayStart(istToday());
  const [lastTpl, doneToday] = await Promise.all([
    prisma.personalTemplate.groupBy({ by: ["clientId"], where: { clientId: { in: ids } }, _max: { updatedAt: true } }),
    prisma.personalTemplate.findMany({ where: { clientId: { in: ids }, updatedAt: { gte: today } }, select: { spocId: true } }),
  ]);
  const lastBy = new Map(lastTpl.map((r) => [r.clientId, r._max.updatedAt]));
  const done = new Set(doneToday.map((r) => r.spocId));
  const byId = new Map(list.map((x) => [x.id, x]));
  for (const x of list) x.last = lastBy.get(x.id) ?? null;

  // candidate SPOCs: CSR line, an e-mail, a real (10-digit) mobile; the dashboard's filters narrow them
  const filterKeys = Object.entries(q).filter(([, v]) => v !== undefined && v !== "" && !(Array.isArray(v) && !v.length));
  out.filtered = filterKeys.length > 0;
  const narrow = out.filtered ? await spocListWhere(req, { ...EMPTY_LIST_QUERY, ...q } as ListSpocsQuery) : {};
  const spocs = await prisma.clientSpoc.findMany({
    where: {
      AND: [
        { clientId: { in: ids }, email: { contains: "@" }, serviceLine: { code: "CSR" } },
        { OR: [{ phone: { not: null } }, { phone2: { not: null } }] },
        narrow,
      ],
    },
    select: {
      id: true, clientId: true, firstName: true, lastName: true, designation: true, email: true, phone: true, phone2: true,
      addedBy: { select: { firstName: true, lastName: true } },
    },
  });
  for (const s of spocs) {
    if (done.has(s.id)) continue;
    if (digits(s.phone).length < 10 && digits(s.phone2).length < 10) continue;
    byId.get(s.clientId)?.spocs.push({
      id: s.id, name: fullName(s), des: s.designation, email: s.email!, m1: s.phone, m2: s.phone2,
      by: s.addedBy ? fullName(s.addedBy) : null,
      rank: (priorityDesig(s.designation) ? 4 : 0) + (s.phone ? 1 : 0) + (s.phone2 ? 1 : 0),
    });
  }
  // longest ago first (never = first)
  const usable = list.filter((x) => x.spocs.length).sort((a, b) => (a.last?.getTime() ?? 0) - (b.last?.getTime() ?? 0) || a.id.localeCompare(b.id));

  // the people and their share
  let people = asAdmin ? [...salesIds] : [me];
  if (asAdmin && !people.length) people = [...new Set(usable.flatMap((x) => x.sales))];
  if (!people.length) return out;
  const quota = c.totalCap > 0 ? Math.max(1, Math.floor(c.totalCap / people.length)) : c.perSales;
  out.perSales = quota;
  // mails Auto-Campaign already wrote today count toward the quota: only the shortfall is picked
  const written = new Map(people.map((p) => [p, 0]));
  const wroteToday = await prisma.ptplJob.findMany({
    where: { tenantId, source: SOURCE, status: "done", finishedAt: { gte: today } },
    select: { spocId: true },
  });
  if (wroteToday.length) {
    const sp = await prisma.clientSpoc.findMany({
      where: { id: { in: wroteToday.map((w) => w.spocId) } },
      select: { client: { select: { assignments: { where: { endedAt: null, role: "SALES" }, select: { userId: true } } } } },
    });
    for (const s of sp)
      for (const a of s.client.assignments) {
        const u = alias.get(a.userId) ?? a.userId;
        if (written.has(u)) {
          written.set(u, written.get(u)! + 1);
          break;
        }
      }
  }
  const cnt = new Map(people.map((p) => [p, 0]));
  const used = new Set<string>();
  for (const who of people) {
    const perClient = new Map<string, number>();
    const need = Math.max(0, quota - (written.get(who) ?? 0));
    for (let cap = Math.max(1, c.perClient); (cnt.get(who) ?? 0) < need && cap <= 50; cap++) {
      let added = false;
      for (const x of usable) {
        if ((cnt.get(who) ?? 0) >= need) break;
        if (asAdmin && !x.sales.includes(who)) continue;
        const sp = x.spocs.filter((s) => !used.has(s.id)).sort((a, b) => b.rank - a.rank);
        for (const s of sp) {
          if ((cnt.get(who) ?? 0) >= need || (perClient.get(x.id) ?? 0) >= cap) break;
          cnt.set(who, (cnt.get(who) ?? 0) + 1);
          used.add(s.id);
          added = true;
          perClient.set(x.id, (perClient.get(x.id) ?? 0) + 1);
          out.rows.push({
            salesId: who, sales: nameOf.get(who) ?? who, clientId: x.id, client: x.name, category: x.cat, last: x.last?.toISOString() ?? null,
            spocId: s.id, name: s.name, designation: s.des, email: s.email, phone: s.m1, phone2: s.m2, spocBy: s.by,
            assignSales: x.sales.filter((u) => people.includes(u)).map((u) => nameOf.get(u) ?? u).join(", "),
          });
        }
      }
      if (!added && cap > Math.max(1, c.perClient)) break;
    }
  }
  out.rows.sort((a, b) => a.sales.localeCompare(b.sales) || a.client.localeCompare(b.client));
  for (const p of people) {
    const mine = asAdmin ? list.filter((x) => x.sales.includes(p)) : list;
    out.people.push({
      id: p, name: nameOf.get(p) ?? p, n: cnt.get(p) ?? 0, written: written.get(p) ?? 0, clients: mine.length,
      withSpoc: mine.filter((x) => x.spocs.length).length, spocs: mine.reduce((t, x) => t + x.spocs.length, 0),
      why: asAdmin && !mine.length ? "no client of these bands is assigned to them" : "",
    });
  }
  return out;
}

export const selectAuto = async (req: Request, res: Response) => {
  const q = req.validatedQuery as Partial<ListSpocsQuery>;
  res.json({ success: true, data: await selectPicks(req, q, isAdmin(req)) });
};

// queue the picked SPOCs' mails (F3 queue, marked Auto-Campaign; admins may write for any sales person's clients)
export const generateBody = z.object({ spocIds: z.array(z.string().uuid()).min(1).max(1000), model: z.string().max(60).optional() });
export async function queueAuto(tenantId: string, userId: string, spocIds: string[], model: string) {
  const open = new Set(
    (await prisma.ptplJob.findMany({ where: { spocId: { in: spocIds }, status: { in: ["queued", "paused", "running"] } }, select: { spocId: true } })).map((j) => j.spocId),
  );
  const add = [...new Set(spocIds)].filter((s) => !open.has(s));
  if (add.length) await prisma.ptplJob.createMany({ data: add.map((spocId) => ({ tenantId, userId, spocId, category: "CSR", model, source: SOURCE })) });
  return { queued: add.length, alreadyQueued: spocIds.length - add.length };
}
export const generateAuto = async (req: Request, res: Response) => {
  const b = req.validatedBody as z.infer<typeof generateBody>;
  const key = await prisma.userAiKey.findUnique({ where: { userId: req.user.id }, select: { userId: true } });
  if (!key) throw ApiError(400, "Add your own Claude key first (🔑 My Claude key)", "NO_KEY");
  // a non-admin may only queue SPOCs of clients assigned to them
  let ids = b.spocIds;
  if (!isAdmin(req)) {
    const ok = await prisma.clientSpoc.findMany({
      where: { id: { in: ids }, client: { assignments: { some: { userId: req.user.id, endedAt: null } } } },
      select: { id: true },
    });
    ids = ok.map((x) => x.id);
  }
  const c = await config(req.user.tenantId);
  if (b.model && !PTPL_MODELS[b.model]) throw ApiError(400, "Unknown model", "BAD_MODEL");
  res.status(201).json({ success: true, data: await queueAuto(req.user.tenantId, req.user.id, ids, b.model ?? c.model) });
};

// ── 2. Generated templates (precamp_info): the mails Auto-Campaign wrote on a day
export const templatesQuery = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() });
async function generatedOn(tenantId: string, day: string) {
  const jobs = await prisma.ptplJob.findMany({
    where: { tenantId, source: SOURCE, status: "done", finishedAt: { gte: dayStart(day), lt: dayStart(addDays(day, 1)) } },
    select: { spocId: true, userId: true, finishedAt: true, costUsd: true, model: true },
    orderBy: { finishedAt: "asc" },
  });
  const spocIds = [...new Set(jobs.map((j) => j.spocId))];
  const [spocs, tpls, assigned] = await Promise.all([
    prisma.clientSpoc.findMany({
      where: { id: { in: spocIds } },
      select: {
        id: true, firstName: true, lastName: true, designation: true, email: true, phone: true,
        addedBy: { select: { firstName: true, lastName: true } },
        client: {
          select: {
            id: true, name: true,
            assignments: { where: { endedAt: null, role: "SALES" }, select: { userId: true, user: { select: { firstName: true, lastName: true } } } },
          },
        },
      },
    }),
    prisma.personalTemplate.findMany({ where: { spocId: { in: spocIds }, category: "CSR" }, select: { id: true, spocId: true, firstSubject: true, flags: true } }),
    prisma.campaignRecipient.findMany({
      where: { spocId: { in: spocIds }, stage: "FRESH", createdAt: { gte: dayStart(day) }, campaign: { channel: "EMAIL" } },
      select: { spocId: true, campaign: { select: { id: true, name: true } } },
    }),
  ]);
  const sp = new Map(spocs.map((s) => [s.id, s]));
  const tp = new Map(tpls.map((t) => [t.spocId, t]));
  const as = new Map(assigned.map((a) => [a.spocId, a.campaign]));
  return jobs
    .filter((j, i, all) => all.findIndex((x) => x.spocId === j.spocId) === i)
    .map((j) => {
      const s = sp.get(j.spocId);
      return {
        spocId: j.spocId,
        name: s ? fullName(s) : null,
        designation: s?.designation ?? null,
        email: s?.email ?? null,
        phone: s?.phone ?? null,
        clientId: s?.client.id ?? null,
        client: s?.client.name ?? null,
        salesIds: s?.client.assignments.map((a) => a.userId) ?? [],
        sales: s?.client.assignments.map((a) => fullName(a.user)).join(", ") ?? "",
        spocBy: s?.addedBy ? fullName(s.addedBy) : null,
        subject: tp.get(j.spocId)?.firstSubject ?? null,
        flags: tp.get(j.spocId)?.flags ?? [],
        templateId: tp.get(j.spocId)?.id ?? null,
        model: j.model,
        writtenAt: j.finishedAt,
        costUsd: Number(j.costUsd),
        campaign: as.get(j.spocId) ?? null,
      };
    });
}
export const generatedTemplates = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof templatesQuery>;
  const day = q.date ?? istToday();
  res.json({ success: true, data: { date: day, rows: await generatedOn(req.user.tenantId, day) } });
};

// ── 3/4. create & assign: one campaign per sales person from the day's generated mails
export const assignBody = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), // which day's generated mails (default today)
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), // the campaign date
  time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  salesIds: z.array(z.string().uuid()).optional(), // only these sales people
});
export async function assignAuto(req: Request, b: z.infer<typeof assignBody>) {
  const c = await config(req.user.tenantId);
  const rows = (await generatedOn(req.user.tenantId, b.day ?? istToday())).filter((r) => !r.campaign);
  // the sales person a mail belongs to: the first configured one among its client's SALES assignees
  const people = c.salesUserIds.length ? c.salesUserIds : [...new Set(rows.flatMap((r) => r.salesIds))];
  const groups = new Map<string, string[]>();
  for (const r of rows) {
    const who = r.salesIds.find((u) => people.includes(u)) ?? r.salesIds[0] ?? "unassigned";
    if (b.salesIds && !b.salesIds.includes(who)) continue;
    groups.set(who, [...(groups.get(who) ?? []), r.spocId]);
  }
  const names = new Map(
    (await prisma.user.findMany({ where: { id: { in: [...groups.keys()].filter((k) => k !== "unassigned") } }, select: { id: true, firstName: true, lastName: true } })).map(
      (u) => [u.id, fullName(u)],
    ),
  );
  const results = [];
  for (const [who, spocIds] of groups) {
    for (let i = 0; i < spocIds.length; i += MAX_PER_CAMPAIGN) {
      const chunk = spocIds.slice(i, i + MAX_PER_CAMPAIGN);
      try {
        const r = await assignCampaign(
          req,
          { spocIds: chunk, date: b.date, category: "CSR", mode: "personal", templateType: "personal", ...(b.time && { time: b.time }) },
          { oneLevel: true, source: CAMPAIGN_SOURCE },
        );
        results.push({ salesId: who, sales: names.get(who) ?? "No sales person", spocs: chunk.length, campaign: r.campaign, assigned: r.assigned, message: r.message ?? null, skipText: r.skipText, reasons: r.reasons });
      } catch (e) {
        results.push({ salesId: who, sales: names.get(who) ?? "No sales person", spocs: chunk.length, campaign: null, assigned: 0, message: (e as Error).message, skipText: [], reasons: [] });
      }
    }
  }
  return { groups: groups.size, results };
}
export const assignAutoHandler = async (req: Request, res: Response) => {
  const b = req.validatedBody as z.infer<typeof assignBody>;
  res.json({ success: true, data: await assignAuto(req, b) });
};

// ── 5. daily report (precamp_report)
export const reportQuery = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() });
export const dailyReport = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof reportQuery>;
  const to = q.to ?? istToday();
  const from = q.from ?? addDays(to, -13);
  const tenantId = req.user.tenantId;
  const jobs = await prisma.ptplJob.findMany({
    where: { tenantId, source: SOURCE, createdAt: { gte: dayStart(from), lt: dayStart(addDays(to, 1)) } },
    select: { spocId: true, status: true, createdAt: true, costUsd: true },
  });
  const camps = await prisma.campaign.findMany({
    where: { tenantId, campaignDate: { gte: new Date(from), lte: new Date(to) }, audience: { path: ["source"], equals: CAMPAIGN_SOURCE } },
    select: { id: true, name: true, campaignDate: true, createdAt: true, recipients: { where: { stage: "FRESH" }, select: { spocId: true } } },
  });
  const allSpocs = [...new Set([...jobs.map((j) => j.spocId), ...camps.flatMap((c) => c.recipients.map((r) => r.spocId))])];
  const sp = await prisma.clientSpoc.findMany({
    where: { id: { in: allSpocs } },
    select: { id: true, client: { select: { assignments: { where: { endedAt: null, role: "SALES" }, select: { userId: true } } } } },
  });
  const c = await config(tenantId);
  const owner = new Map(sp.map((s) => [s.id, s.client.assignments.map((a) => a.userId).find((u) => c.salesUserIds.includes(u)) ?? s.client.assignments[0]?.userId ?? "-"]));
  const key = (d: string, u: string) => `${d}|${u}`;
  const rows = new Map<string, { day: string; salesId: string; picked: number; written: number; skipped: number; failed: number; waiting: number; assigned: number; campaigns: string[]; costUsd: number }>();
  const row = (d: string, u: string) => {
    const k = key(d, u);
    if (!rows.has(k)) rows.set(k, { day: d, salesId: u, picked: 0, written: 0, skipped: 0, failed: 0, waiting: 0, assigned: 0, campaigns: [], costUsd: 0 });
    return rows.get(k)!;
  };
  const ist = (d: Date) => new Date(d.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
  for (const j of jobs) {
    const r = row(ist(j.createdAt), owner.get(j.spocId) ?? "-");
    r.picked++;
    r.costUsd += Number(j.costUsd);
    if (j.status === "done") r.written++;
    else if (j.status === "skipped") r.skipped++;
    else if (j.status === "failed") r.failed++;
    else if (["queued", "running", "paused"].includes(j.status)) r.waiting++;
  }
  for (const cm of camps) {
    const d = ist(cm.createdAt);
    const per = new Map<string, number>();
    for (const r of cm.recipients) per.set(owner.get(r.spocId) ?? "-", (per.get(owner.get(r.spocId) ?? "-") ?? 0) + 1);
    for (const [u, n] of per) {
      const r = row(d, u);
      r.assigned += n;
      if (!r.campaigns.includes(cm.name)) r.campaigns.push(cm.name);
    }
  }
  const names = new Map(
    (await prisma.user.findMany({ where: { id: { in: [...new Set([...rows.values()].map((r) => r.salesId))].filter((u) => u !== "-") } }, select: { id: true, firstName: true, lastName: true } })).map(
      (u) => [u.id, fullName(u)],
    ),
  );
  res.json({
    success: true,
    data: {
      from,
      to,
      rows: [...rows.values()]
        .map((r) => ({ ...r, sales: names.get(r.salesId) ?? "No sales person", costUsd: Math.round(r.costUsd * 1000) / 1000 }))
        .sort((a, b) => b.day.localeCompare(a.day) || a.sales.localeCompare(b.sales)),
    },
  });
};

/** the SPOCs behind one number of the daily report (CASPA acRepDetail: click any value) */
export const reportDetailQuery = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  salesId: z.union([z.string().uuid(), z.literal("-")]),
  kind: z.enum(["picked", "written", "skipped", "failed", "waiting", "assigned"]),
});
export const dailyReportDetail = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof reportDetailQuery>;
  const tenantId = req.user.tenantId;
  const created = { gte: dayStart(q.day), lt: dayStart(addDays(q.day, 1)) };
  type Line = { spocId: string; status: string; note: string | null; campaign: { id: string; name: string } | null };
  let lines: Line[];
  if (q.kind === "assigned") {
    const camps = await prisma.campaign.findMany({
      where: { tenantId, createdAt: created, audience: { path: ["source"], equals: CAMPAIGN_SOURCE } },
      select: { id: true, name: true, recipients: { where: { stage: "FRESH" }, select: { spocId: true } } },
    });
    lines = camps.flatMap((c) => c.recipients.map((r) => ({ spocId: r.spocId, status: "assigned", note: null, campaign: { id: c.id, name: c.name } })));
  } else {
    const status = { picked: undefined, written: ["done"], skipped: ["skipped"], failed: ["failed"], waiting: ["queued", "running", "paused"] }[q.kind];
    const jobs = await prisma.ptplJob.findMany({
      where: { tenantId, source: SOURCE, createdAt: created, ...(status && { status: { in: status } }) },
      select: { spocId: true, status: true, why: true },
    });
    lines = jobs.map((j) => ({ spocId: j.spocId, status: j.status, note: j.why, campaign: null }));
  }
  const ids = [...new Set(lines.map((l) => l.spocId))];
  const [c, spocs, tpls] = await Promise.all([
    config(tenantId),
    prisma.clientSpoc.findMany({
      where: { id: { in: ids } },
      select: {
        id: true, firstName: true, lastName: true, designation: true, email: true,
        client: {
          select: {
            id: true, name: true, company: { select: { category: { select: { label: true } } } },
            assignments: { where: { endedAt: null, role: "SALES" }, select: { userId: true } },
          },
        },
      },
    }),
    prisma.personalTemplate.findMany({ where: { spocId: { in: ids }, category: "CSR" }, select: { id: true, spocId: true, firstSubject: true } }),
  ]);
  const tp = new Map(tpls.map((t) => [t.spocId, t]));
  // the same owner rule as the report itself, so the list always has as many rows as the number
  const sp = new Map(spocs.map((s) => [s.id, s]));
  const owner = (id: string) => {
    const who = sp.get(id)?.client.assignments.map((a) => a.userId) ?? [];
    return who.find((u) => c.salesUserIds.includes(u)) ?? who[0] ?? "-";
  };
  res.json({
    success: true,
    data: lines.filter((l) => owner(l.spocId) === q.salesId).map((l) => {
      const s = sp.get(l.spocId);
      const t = tp.get(l.spocId);
      return {
        ...l,
        name: s ? fullName(s) : null, designation: s?.designation ?? null, email: s?.email ?? null,
        clientId: s?.client.id ?? null, client: s?.client.name ?? null, category: s?.client.company?.category?.label ?? null,
        templateId: t?.id ?? null, subject: t?.firstSubject ?? null,
      };
    }),
  });
};

// ── auto-pilot: every working day from the set time — pick and queue; once the day's mails are written,
// create & assign them (campaign date = that day, or the next working day after 17:00)
const working = async (tenantId: string, ymd: string) => {
  const dow = new Date(`${ymd}T00:00:00Z`).getUTCDay();
  if (dow === 0 || dow === 6) return false;
  return !(await prisma.holiday.findFirst({ where: { tenantId, date: new Date(ymd) }, select: { id: true } }));
};
async function pilotOnce() {
  const today = istToday();
  const hm = istNow().toISOString().slice(11, 16);
  const cfgs = await prisma.autoCampaignConfig.findMany({ where: { autopilot: true, autopilotBy: { not: null } } });
  for (const c of cfgs) {
    if (hm < c.autopilotAt || !(await working(c.tenantId, today))) continue;
    const stage = c.lastPilotDay === today ? (c.lastPilotNote ?? "") : "";
    if (stage.startsWith("assigned") || stage.startsWith("failed")) continue;
    await runInTenant(c.tenantId, async () => {
      const u = await prisma.user.findUnique({
        where: { id: c.autopilotBy! },
        select: { id: true, tenantId: true, isSuperAdmin: true, caspaUserType: true, isActive: true },
      });
      const note = (n: string) => prisma.autoCampaignConfig.update({ where: { tenantId: c.tenantId }, data: { lastPilotDay: today, lastPilotNote: n.slice(0, 500) } });
      if (!u?.isActive) {
        await note("failed: the person who switched the auto-pilot on is no longer active");
        return;
      }
      // the person the auto-pilot runs as: admin scope (it picks for every sales person)
      const req = { user: u, scope: true, permissions: { "outreach.manage": true } } as unknown as Request;
      try {
        if (!stage) {
          const picks = await selectPicks(req, {}, true);
          const r = await queueAuto(c.tenantId, u.id, picks.rows.map((p) => p.spocId), c.model);
          await note(`writing: ${r.queued} queued at ${hm}`);
          return;
        }
        if (stage.startsWith("writing")) {
          const left = await prisma.ptplJob.count({ where: { tenantId: c.tenantId, userId: u.id, source: SOURCE, status: { in: ["queued", "running"] } } });
          if (left) return;
          let date = today;
          if (hm >= "17:00" || !(await working(c.tenantId, date))) {
            do date = addDays(date, 1);
            while (!(await working(c.tenantId, date)));
          }
          const r = await assignAuto(req, { day: today, date });
          const n = r.results.reduce((t, x) => t + x.assigned, 0);
          await note(`assigned: ${n} SPOCs in ${r.results.filter((x) => x.campaign).length} campaigns for ${date}`);
        }
      } catch (e) {
        await note(`failed: ${(e as Error).message}`);
        loggers.error("Auto-Campaign auto-pilot failed", (e as Error).message);
      }
    });
  }
}
let piloting = false;
export const startAutoPilot = () => {
  const seconds = Number(process.env.AUTOPILOT_SECONDS ?? 60);
  if (!seconds) return;
  const t = setInterval(() => {
    if (piloting) return;
    piloting = true;
    void pilotOnce()
      .catch((e) => loggers.error("Auto-pilot tick failed", (e as Error).message))
      .finally(() => {
        piloting = false;
      });
  }, seconds * 1000);
  t.unref();
};
