// File: mailStatus.controller.ts
// Path: src/controller/mailStatus.controller.ts
//
// CASPA's campaign screen, read-only tabs (view_spoc_csr_dashboard.php):
//   E2 Mail Status   (mail_stages ?reach=1)   SPOCs who received First Contact / Follow-up 1–5, and the
//                                             never-contacted ones — a chip narrows the workspace list (?mailStage=)
//   E3 Coverage      (camp_coverage + _list)  Total Clients / Total SPOCs / Done (no SPOC left never-contacted)
//                                             / Not Done, with the clients behind each
// Both follow every workspace filter and only count SPOCs with a usable email, as CASPA does.
//
//   GET /spocs/mail-status            { stages, coverage }
//   GET /spocs/mail-status/clients    ?which=clients|done|notdone → per client: SPOCs, mailed, never contacted

import { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";
import { mailStageWhere, mailableSpoc, neverMailed } from "@/controller/spocClientFilters";
import { listSpocsQuery, type ListSpocsQuery } from "@/validators/client.validators";

const base = listSpocsQuery.omit({ sortBy: true, sortDir: true, page: true, limit: true, mailStage: true });
export const mailStatusQuery = base;
export const mailStatusClientsQuery = base.extend({ which: z.enum(["clients", "done", "notdone"]).default("clients") });

const slice = async (req: Request) => {
  const q = req.validatedQuery as ListSpocsQuery;
  const where = await spocListWhere(req, { ...EMPTY_LIST_QUERY, ...q, mailStage: undefined } as ListSpocsQuery);
  return { AND: [where, mailableSpoc] } as Prisma.ClientSpocWhereInput;
};

/** per client: mailable SPOCs and the never-contacted ones */
const perClient = async (where: Prisma.ClientSpocWhereInput) => {
  const [all, fresh] = await Promise.all([
    prisma.clientSpoc.groupBy({ by: ["clientId"], where, _count: { _all: true } }),
    prisma.clientSpoc.groupBy({ by: ["clientId"], where: { AND: [where, neverMailed] }, _count: { _all: true } }),
  ]);
  const f = new Map(fresh.map((r) => [r.clientId, r._count._all]));
  return all.map((r) => ({ clientId: r.clientId, spocs: r._count._all, fresh: f.get(r.clientId) ?? 0 }));
};

export const mailStatus = async (req: Request, res: Response) => {
  const where = await slice(req);
  const keys = ["fresh", "s0", "s1", "s2", "s3", "s4", "s5"] as const;
  const [counts, clients] = await Promise.all([
    Promise.all(keys.map((k) => prisma.clientSpoc.count({ where: { AND: [where, mailStageWhere(k)] } }))),
    perClient(where),
  ]);
  const totalSpocs = clients.reduce((a, c) => a + c.spocs, 0);
  const freshSpocs = clients.reduce((a, c) => a + c.fresh, 0);
  res.json({
    success: true,
    data: {
      stages: Object.fromEntries(keys.map((k, i) => [k, counts[i]])),
      coverage: {
        totalClients: clients.length,
        totalSpocs,
        freshSpocs,
        mailedSpocs: totalSpocs - freshSpocs,
        doneClients: clients.filter((c) => c.fresh === 0).length,
        notDoneClients: clients.filter((c) => c.fresh > 0).length,
      },
    },
  });
};

export const mailStatusClients = async (req: Request, res: Response) => {
  const { which } = req.validatedQuery as { which: "clients" | "done" | "notdone" };
  const rows = (await perClient(await slice(req))).filter((c) =>
    which === "done" ? c.fresh === 0 : which === "notdone" ? c.fresh > 0 : true,
  );
  const names = await prisma.client.findMany({
    where: { id: { in: rows.map((r) => r.clientId) } },
    select: { id: true, name: true, legacyCaspaId: true },
  });
  const byId = new Map(names.map((c) => [c.id, c]));
  const data = rows
    .map((r) => ({
      id: r.clientId,
      name: byId.get(r.clientId)?.name ?? "—",
      caspaId: byId.get(r.clientId)?.legacyCaspaId ?? null,
      spocs: r.spocs,
      mailed: r.spocs - r.fresh,
      fresh: r.fresh,
    }))
    .sort((a, b) => b.fresh - a.fresh || a.name.localeCompare(b.name));
  res.json({ success: true, data });
};

// ── E1 hub, channel views (CASPA ?api=chan_list / ?api=li_list): the same SPOCs (filters + scope, with an
// e-mail) split by channel. "Mailed" = a sent e-mail campaign mail; "messaged" = a sent WhatsApp campaign message.
const mailedW: Prisma.ClientSpocWhereInput = { campaignRecipients: { some: { campaign: { channel: "EMAIL" }, sentAt: { not: null } } } };
const waW: Prisma.ClientSpocWhereInput = { campaignRecipients: { some: { campaign: { channel: "WHATSAPP" }, sentAt: { not: null } } } };
const CHAN: Record<string, Prisma.ClientSpocWhereInput> = {
  both: { AND: [mailedW, waW] },
  email: { AND: [mailedW, { NOT: waW }] },
  wa: { AND: [{ NOT: mailedW }, waW] },
  none: { AND: [{ NOT: mailedW }, { NOT: waW }] },
};
const hasLi: Prisma.ClientSpocWhereInput = { linkedinUrl: { contains: "linkedin.", mode: "insensitive" } };
// a person's note about LinkedIn ("Linkedin connection sent"); sift's own "CASPA also had for this person: …" import notes are not activity
const liNote: Prisma.ClientNoteWhereInput = { content: { contains: "linkedin", mode: "insensitive" }, NOT: { content: { startsWith: "CASPA also had" } } };
const LI: Record<string, Prisma.ClientSpocWhereInput> = {
  has: hasLi,
  none: { NOT: hasLi },
  activity: { notesList: { some: { OR: [liNote, { content: { contains: "linked in", mode: "insensitive" } }], NOT: { content: { startsWith: "CASPA also had" } } } } },
};
const pageQ = { q2: z.string().trim().max(100).optional(), page: z.coerce.number().int().min(1).default(1) };
export const channelListQuery = base.extend({ chan: z.enum(["both", "email", "wa", "none"]).default("both"), ...pageQ });
export const linkedinListQuery = base.extend({ li: z.enum(["has", "none", "activity"]).default("has"), ...pageQ });

const searchW = (q?: string): Prisma.ClientSpocWhereInput[] =>
  q
    ? [{ OR: [
        { client: { name: { contains: q, mode: "insensitive" } } },
        { firstName: { contains: q, mode: "insensitive" } },
        { lastName: { contains: q, mode: "insensitive" } },
        { email: { contains: q, mode: "insensitive" } },
        { designation: { contains: q, mode: "insensitive" } },
      ] }]
    : [];
const ROW = {
  id: true, firstName: true, lastName: true, designation: true, email: true, phone: true, linkedinUrl: true, callStatus: true,
  client: { select: { id: true, name: true, company: { select: { category: { select: { label: true } } } } } },
} satisfies Prisma.ClientSpocSelect;
const PAGE = 100;

export const channelList = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof channelListQuery>;
  const where = await slice(req);
  const [both, email, wa, none] = await Promise.all(
    (["both", "email", "wa", "none"] as const).map((k) => prisma.clientSpoc.count({ where: { AND: [where, CHAN[k]!, ...searchW(q.q2)] } })),
  );
  const rows = await prisma.clientSpoc.findMany({
    where: { AND: [where, CHAN[q.chan]!, ...searchW(q.q2)] },
    select: {
      ...ROW,
      notesList: { select: { content: true, createdAt: true, author: { select: { firstName: true, lastName: true } } }, orderBy: { createdAt: "desc" }, take: 5 },
      callEvents: { select: { status: true, prevStatus: true, occurredAt: true }, orderBy: { occurredAt: "desc" }, take: 5 },
      tasks: { select: { title: true, dueAt: true, status: true }, orderBy: { createdAt: "desc" }, take: 5 },
      campaignRecipients: { where: { sentAt: { not: null } }, select: { sentAt: true, campaign: { select: { channel: true } } } },
    },
    orderBy: { createdAt: "desc" },
    skip: (q.page - 1) * PAGE,
    take: PAGE,
  });
  res.json({
    success: true,
    data: {
      counts: { both, email, wa, none },
      chan: q.chan,
      page: q.page,
      pageSize: PAGE,
      rows: rows.map(({ campaignRecipients, ...r }) => {
        const m = campaignRecipients.filter((x) => x.campaign.channel === "EMAIL");
        const w = campaignRecipients.filter((x) => x.campaign.channel === "WHATSAPP");
        const last = (l: typeof m) => l.reduce<Date | null>((a, x) => (!a || (x.sentAt && x.sentAt > a) ? x.sentAt : a), null);
        return { ...r, mails: m.length, lastMail: last(m), waSent: w.length, lastWa: last(w) };
      }),
    },
  });
};

export const linkedinList = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof linkedinListQuery>;
  const where = await slice(req);
  const [has, none, activity] = await Promise.all(
    (["has", "none", "activity"] as const).map((k) => prisma.clientSpoc.count({ where: { AND: [where, LI[k]!, ...searchW(q.q2)] } })),
  );
  const rows = await prisma.clientSpoc.findMany({
    where: { AND: [where, LI[q.li]!, ...searchW(q.q2)] },
    select: {
      ...ROW,
      notesList: {
        where: { OR: [liNote, { content: { contains: "linked in", mode: "insensitive" } }], NOT: { content: { startsWith: "CASPA also had" } } },
        select: { content: true, createdAt: true },
        orderBy: { createdAt: "desc" },
        take: 5,
      },
    },
    orderBy: { createdAt: "desc" },
    skip: (q.page - 1) * PAGE,
    take: PAGE,
  });
  res.json({ success: true, data: { counts: { has, none, activity }, li: q.li, page: q.page, pageSize: PAGE, rows } });
};
