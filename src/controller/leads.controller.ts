// File: leads.controller.ts
// Path: src/controller/leads.controller.ts
//
// CASPA's 🎯 Pre MQL / 🤝 MQL / 🏆 SQL board (combined_spoc_dashboard.php b2ispoc_sqlLeads), DERIVED:
//   a lead      = a SPOC who replied to a campaign (email or WhatsApp), or was added as a Pre MQL by hand
//                 (here: leadStage set to PRE_MQL / MQL / SQL by a person)
//   MQL         = the lead has a meeting booked            ("[12 Dec 2026] MQL = meeting booked")
//   proposal    = a meeting carries a proposal status
//   SQL (deal)  = a proposal closed (not lost), or the MOU was signed
// Owner of a lead = the SPOC's owner (CASPA spoc_by → handlerId). Super admin sees every lead.

import { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { spocScopeWhere } from "@/services/scope.service";
import { spocListWhere } from "@/controller/spoc.controller";
import { listSpocsQuery, type ListSpocsQuery } from "@/validators/client.validators";
import { ApiError } from "@/utils/httpError";
import { CALL_STATUS_LABELS } from "@/controller/callPriority.controller";
import { logClientActivity } from "@/services/clientActivity.service";

const USER = { select: { id: true, firstName: true, lastName: true } } as const;
const who = (u: { id: string; firstName: string; lastName: string } | null) =>
  u ? { id: u.id, name: `${u.firstName} ${u.lastName}`.trim() } : null;
export const CLOSED = /(deal\s*(completed|closed)|closed\s*won|won)/i;
export const LOST = /lost/i;

export const leadsQuery = z.object({
  /** last-contact date range (YYYY-MM-DD) — CASPA filters on the lead's latest reply */
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  userId: z.string().optional(),
  /** whose book — mine, my team's, everyone I may see. Same meaning as the dashboard's coverage
   *  owner, so the dashboard's Pre-MQL / MQL / SQL counts match the board those buttons open. */
  owner: z.enum(["me", "team", "all"]).optional(),
  /** the dashboard's filter panel, whole, as a query string ("desig=__priority__&cCountry=…") —
   *  parsed exactly as coverage does, so the board narrows with the same filters as the funnel. */
  f: z.string().max(8000).optional(),
});

export const getLeads = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof leadsQuery>;

  // Build the SPOC slice exactly as the roster and the dashboard funnel do (spocListWhere): scope,
  // every filter-panel chip (from `f`), and the owner. So the board that a funnel button opens
  // shows the same set the button counted — derivation, scope and filters all line up.
  //   owner me / team  -> handledBy (for an Associate that means their assigned-client scope, not
  //                       handlerId, which is why an Associate's MY counts used to come out 0)
  //   owner all / super admin default -> no owner narrowing (everyone in scope)
  //   userId (the super-admin / manager picker) -> that one handler
  const panel = (
    q.f ? listSpocsQuery.parse(Object.fromEntries(new URLSearchParams(q.f))) : listSpocsQuery.parse({})
  ) as ListSpocsQuery;
  const handledBy =
    q.owner === "me"
      ? "me"
      : q.owner === "team"
        ? "team"
        : q.owner === "all" || q.userId || req.user.isSuperAdmin
          ? undefined
          : "me"; // a non-super-admin's own book by default (the standalone page)
  const listQ: ListSpocsQuery = {
    ...panel,
    handledBy,
    ...(q.userId && q.userId !== "all" ? { handlerId: [q.userId] } : {}),
  };
  const base = await spocListWhere(req, listQ);

  const spocs = await prisma.clientSpoc.findMany({
    where: {
      AND: [
        base,
        {
          OR: [
            { campaignRecipients: { some: { repliedAt: { not: null } } } },
            { leadStage: { not: "NONE" } },
            // CASPA "＋ Add Pre MQL": came back by call / WhatsApp / LinkedIn, recorded by hand
            { preMqlEntries: { some: { deletedAt: null } } },
          ],
        },
      ],
    },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      designation: true,
      email: true,
      phone: true,
      leadStage: true,
      leadStageAt: true,
      leadStageBy: USER,
      callStatus: true,
      callStatusAt: true,
      lastCallAt: true,
      handler: USER,
      businessUnit: { select: { id: true, name: true } },
      serviceLine: { select: { id: true, name: true } },
      // CASPA: the team's latest comment under the journey
      notesList: {
        orderBy: { createdAt: "desc" },
        take: 1,
        select: { content: true, createdAt: true, author: USER },
      },
      client: {
        select: {
          id: true,
          name: true,
          assignments: { where: { endedAt: null, role: "SALES" }, select: { user: USER } },
        },
      },
      campaignRecipients: {
        where: { repliedAt: { not: null } },
        select: {
          repliedAt: true,
          campaign: { select: { id: true, name: true, channel: true, createdBy: USER } },
          events: {
            where: { type: "REPLIED" },
            orderBy: { at: "desc" },
            take: 1,
            select: { at: true, raw: true },
          },
        },
      },
      preMqlEntries: {
        where: { deletedAt: null },
        select: {
          id: true,
          source: true,
          receivedAt: true,
          remarks: true,
          createdBy: USER,
        },
        orderBy: { receivedAt: "desc" },
      },
      tasks: {
        where: { kind: "MEETING" },
        select: {
          id: true,
          dueAt: true,
          meeting: {
            select: {
              meetingStatus: true,
              proposalStatus: true,
              mouShared: true,
              revenueAmountRs: true,
            },
          },
        },
      },
    },
    take: 5000,
  });

  const rows = spocs.map((s) => {
    const email = s.campaignRecipients.filter(
      (r) => r.campaign.channel === "EMAIL",
    );
    const wa = s.campaignRecipients.filter(
      (r) => r.campaign.channel === "WHATSAPP",
    );
    const replies = [...s.campaignRecipients].sort(
      (a, b) => +b.repliedAt! - +a.repliedAt!,
    );
    const last = replies[0];
    const raw = (last?.events[0]?.raw ?? {}) as {
      subject?: string;
      text?: string;
    };
    const meetings = s.tasks.length;
    const proposals = s.tasks.filter(
      (t) => (t.meeting?.proposalStatus ?? "").trim() !== "",
    ).length;
    const deals = s.tasks.filter(
      (t) =>
        (CLOSED.test(t.meeting?.proposalStatus ?? "") &&
          !LOST.test(t.meeting?.proposalStatus ?? "")) ||
        t.meeting?.mouShared === true,
    ).length;
    const revenueRs = s.tasks.reduce(
      (n, t) => n + Number(t.meeting?.revenueAmountRs ?? 0),
      0,
    );
    const derived = deals ? "SQL" : meetings ? "MQL" : "PRE_MQL";
    const rank = { NONE: 0, PRE_MQL: 1, MQL: 2, SQL: 3 } as const;
    const stage = rank[s.leadStage] > rank[derived] ? s.leadStage : derived;
    const added = s.preMqlEntries;
    const firstAdded = added.length
      ? added[added.length - 1]!.receivedAt
      : null;
    const firstReply =
      [
        replies.length ? replies[replies.length - 1]!.repliedAt : null,
        firstAdded,
      ]
        .filter((d): d is Date => !!d)
        .sort((a, b) => +a - +b)[0] ?? null;
    const lastContact =
      [last?.repliedAt, added[0]?.receivedAt, s.leadStageAt]
        .filter((d): d is Date => !!d)
        .sort((a, b) => +b - +a)[0] ?? null;
    // CASPA "latest activity": the newest of reply, comeback added by hand, call, meeting, proposal
    const acts: { what: string; at: Date | null }[] = [];
    if (last)
      acts.push({
        what: last.campaign.channel === "WHATSAPP" ? "💬 WhatsApp reply" : "✉ Email reply",
        at: last.repliedAt,
      });
    if (added[0])
      acts.push({
        what: added[0].source === "Call" ? "📞 Pre call received" : `📞 ${added[0].source} (added)`,
        at: added[0].receivedAt,
      });
    if (s.callStatus)
      acts.push({ what: `☎ Called · ${CALL_STATUS_LABELS[s.callStatus]}`, at: s.callStatusAt });
    for (const t of s.tasks) {
      const st = t.meeting?.meetingStatus?.trim();
      const pr = t.meeting?.proposalStatus?.trim();
      acts.push({ what: `📅 Meeting${st ? ` · ${st}` : " booked"}`, at: t.dueAt });
      if (pr) acts.push({ what: `📝 Proposal · ${pr}`, at: t.dueAt });
    }
    acts.sort((a, b) => +(b.at ?? 0) - +(a.at ?? 0));
    const note = s.notesList[0];
    return {
      spocId: s.id,
      name: `${s.firstName} ${s.lastName ?? ""}`.trim(),
      designation: s.designation,
      email: s.email,
      phone: s.phone,
      client: { id: s.client.id, name: s.client.name },
      businessUnit: s.businessUnit,
      serviceLine: s.serviceLine,
      // CASPA "Created By": who made the campaign they replied to, or who added them by hand
      createdBy: last ? who(last.campaign.createdBy) : added[0] ? who(added[0].createdBy) : null,
      activity: deals ? { what: `🎉 Deal closed${deals > 1 ? ` (${deals})` : ""}`, at: null } : (acts[0] ?? null),
      comment: note
        ? { text: note.content.slice(0, 400), at: note.createdAt, by: who(note.author)?.name ?? null }
        : null,
      owner: who(s.handler),
      assignedSales: s.client.assignments.map((a) => who(a.user)!),
      stage,
      manual:
        s.leadStage !== "NONE"
          ? { stage: s.leadStage, at: s.leadStageAt, by: who(s.leadStageBy) }
          : null,
      emailReplies: email.length,
      waReplies: wa.length,
      firstReply,
      lastContact,
      lastReply: last
        ? {
            at: last.repliedAt,
            channel: last.campaign.channel,
            campaign: { id: last.campaign.id, name: last.campaign.name },
            subject: raw.subject ?? null,
            text: raw.text ? String(raw.text).slice(0, 300) : null,
          }
        : null,
      callStatus: s.callStatus,
      callStatusAt: s.callStatusAt,
      lastCallAt: s.lastCallAt,
      meetings,
      proposals,
      deals,
      revenueRs,
      // CASPA "📞 Added": the hand-recorded comebacks
      added: added.map((a) => ({
        id: a.id,
        source: a.source,
        at: a.receivedAt,
        remarks: a.remarks,
        by: who(a.createdBy),
      })),
    };
  });

  const inRange = (d: Date | null) => {
    if (!q.from && !q.to) return true;
    if (!d) return false;
    const day = new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
    return (!q.from || day >= q.from) && (!q.to || day <= q.to);
  };
  const list = rows
    .filter((r) => inRange(r.lastContact))
    .sort((a, b) => +(b.lastContact ?? 0) - +(a.lastContact ?? 0));

  res.json({
    success: true,
    data: {
      rows: list,
      counts: {
        leads: list.length,
        preMql: list.filter((r) => r.stage === "PRE_MQL").length,
        mql: list.filter((r) => r.stage === "MQL").length,
        sql: list.filter((r) => r.stage === "SQL").length,
        emailReplies: list.filter((r) => r.emailReplies > 0).length,
        waReplies: list.filter((r) => r.waReplies > 0).length,
        manual: list.filter((r) => r.manual).length,
        called: list.filter((r) => r.callStatus).length,
        notCalled: list.filter((r) => !r.callStatus).length,
        meetings: list.filter((r) => r.meetings > 0).length,
        proposals: list.filter((r) => r.proposals > 0).length,
        noOwner: list.filter((r) => !r.owner).length,
        // CASPA "No SPOC By" tab: the lead's client has no Assigned Sales
        noSales: list.filter((r) => !r.assignedSales.length).length,
        added: list.filter((r) => r.added.length > 0).length,
        revenueRs: list.reduce((n, r) => n + r.revenueRs, 0),
      },
    },
  });
};

// ── CASPA "＋ Add Pre MQL" (pm_lookup / pm_save / pm_delete) ────────────────────────────────
export const PREMQL_SOURCES = [
  "Call",
  "WhatsApp",
  "LinkedIn",
  "Email",
  "Walk-in",
  "Other",
] as const;

export const lookupQuery = z.object({
  email: z.string().trim().toLowerCase().email(),
});
/** GET /leads/manual/lookup?email= — the SPOCs with this email (only an existing SPOC can be added) */
export const lookupSpocByEmail = async (req: Request, res: Response) => {
  const { email } = req.validatedQuery as z.infer<typeof lookupQuery>;
  const scope = await spocScopeWhere(req.user, req.scope!);
  const rows = await prisma.clientSpoc.findMany({
    where: {
      ...scope,
      isActive: true,
      email: { equals: email, mode: "insensitive" },
    },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      designation: true,
      phone: true,
      handler: USER,
      client: {
        select: {
          id: true,
          name: true,
          assignments: { where: { endedAt: null, role: "SALES" }, select: { user: USER } },
        },
      },
    },
    take: 20,
  });
  res.json({
    success: true,
    data: rows.map((s) => ({
      id: s.id,
      name: `${s.firstName} ${s.lastName ?? ""}`.trim(),
      designation: s.designation,
      phone: s.phone,
      spocBy: who(s.handler),
      client: { id: s.client.id, name: s.client.name },
      assignedSales: s.client.assignments.map((a) => who(a.user)!),
    })),
  });
};

export const manualBody = z.object({
  spocId: z.string().uuid(),
  source: z.enum(PREMQL_SOURCES).default("Call"),
  receivedAt: z.coerce.date(),
  remarks: z.string().trim().max(5000).optional().nullable(),
  spocById: z.string().uuid().optional().nullable(),
});

const saveManual = async (req: Request, id: string | null) => {
  const b = req.validatedBody as z.infer<typeof manualBody>;
  if (+b.receivedAt > Date.now() + 10 * 60_000)
    throw ApiError(400, "Call received at cannot be in the future", "FUTURE");
  const scope = await spocScopeWhere(req.user, req.scope!);
  const spoc = await prisma.clientSpoc.findFirst({
    where: { ...scope, id: b.spocId },
    select: { id: true, clientId: true, firstName: true, lastName: true },
  });
  if (!spoc) throw ApiError(404, "That SPOC is not in your list", "NO_SPOC");
  const dup = await prisma.preMqlEntry.findFirst({
    where: {
      spocId: spoc.id,
      receivedAt: b.receivedAt,
      deletedAt: null,
      ...(id && { id: { not: id } }),
    },
    select: { id: true },
  });
  if (dup)
    throw ApiError(
      409,
      "This call is already added (same person, same time)",
      "DUPLICATE",
    );
  if (b.spocById) {
    const u = await prisma.user.findFirst({
      where: { id: b.spocById, isActive: true },
      select: { id: true },
    });
    if (!u)
      throw ApiError(
        400,
        "SPOC By: pick an active person from the list",
        "BAD_USER",
      );
  }
  return prisma.$transaction(async (tx) => {
    const data = {
      source: b.source,
      receivedAt: b.receivedAt,
      remarks: b.remarks ?? null,
      spocById: b.spocById ?? null,
      spocId: spoc.id,
      clientId: spoc.clientId,
    };
    const row = id
      ? await tx.preMqlEntry.update({
          where: { id },
          data,
          select: { id: true },
        })
      : await tx.preMqlEntry.create({
          data: {
            ...data,
            tenantId: req.user.tenantId,
            createdById: req.user.id,
          },
          select: { id: true },
        });
    // CASPA: SPOC By who is not yet one of the client's Assigned Sales is added (nobody removed)
    let assigned = false;
    if (b.spocById) {
      const has = await tx.clientAssignment.findFirst({
        where: { clientId: spoc.clientId, userId: b.spocById, endedAt: null, role: "SALES" },
        select: { id: true },
      });
      if (!has) {
        await tx.clientAssignment.create({
          data: {
            clientId: spoc.clientId,
            userId: b.spocById,
            assignedById: req.user.id,
            note: "Pre MQL added",
            role: "SALES",
          },
        });
        assigned = true;
      }
    }
    await logClientActivity(tx, {
      clientId: spoc.clientId,
      spocId: spoc.id,
      actorId: req.user.id,
      type: "INTERACTION_LOGGED",
      summary: `Pre MQL ${id ? "updated" : "added"}: ${spoc.firstName} came back by ${b.source}${b.remarks ? ` — ${b.remarks.slice(0, 140)}` : ""}`,
      meta: {
        preMqlId: row.id,
        source: b.source,
        ...(assigned && { assignedUserId: b.spocById }),
      },
    });
    return { id: row.id, assigned };
  });
};

export const createManual = async (req: Request, res: Response) => {
  res.status(201).json({ success: true, data: await saveManual(req, null) });
};
export const updateManual = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const own = await prisma.preMqlEntry.findFirst({
    where: { id, deletedAt: null },
    select: { id: true },
  });
  if (!own) throw ApiError(404, "Entry not found", "NOT_FOUND");
  res.json({ success: true, data: await saveManual(req, id) });
};
export const deleteManual = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const own = await prisma.preMqlEntry.findFirst({
    where: { id, deletedAt: null },
    select: { id: true },
  });
  if (!own) throw ApiError(404, "Entry not found", "NOT_FOUND");
  await prisma.preMqlEntry.update({
    where: { id },
    data: { deletedAt: new Date(), deletedById: req.user.id },
  });
  res.json({ success: true, data: { id } });
};

export const manualQuery = z.object({
  days: z.coerce.number().int().min(1).max(3650).default(365),
});
/** CASPA "📞 Added" tab: every hand-recorded comeback */
export const listManual = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof manualQuery>;
  const scope = await spocScopeWhere(req.user, req.scope!);
  const rows = await prisma.preMqlEntry.findMany({
    where: {
      deletedAt: null,
      receivedAt: { gte: new Date(Date.now() - q.days * 86_400_000) },
      spoc: scope,
    },
    select: {
      id: true,
      source: true,
      receivedAt: true,
      remarks: true,
      createdAt: true,
      createdBy: USER,
      spocBy: USER,
      spoc: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          designation: true,
          email: true,
          phone: true,
          businessUnit: { select: { id: true, name: true } },
          serviceLine: { select: { id: true, name: true } },
        },
      },
      client: { select: { id: true, name: true } },
    },
    orderBy: { receivedAt: "desc" },
    take: 2000,
  });
  res.json({
    success: true,
    data: rows.map((r) => ({
      id: r.id,
      source: r.source,
      receivedAt: r.receivedAt,
      remarks: r.remarks,
      createdAt: r.createdAt,
      addedBy: who(r.createdBy),
      spocBy: who(r.spocBy),
      spoc: {
        id: r.spoc.id,
        name: `${r.spoc.firstName} ${r.spoc.lastName ?? ""}`.trim(),
        designation: r.spoc.designation,
        email: r.spoc.email,
        phone: r.spoc.phone,
        businessUnit: r.spoc.businessUnit,
        serviceLine: r.spoc.serviceLine,
      },
      client: r.client,
    })),
  });
};
