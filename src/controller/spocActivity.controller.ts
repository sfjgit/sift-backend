import type { Request, Response } from "express";
import prisma from "@/utils/prisma/client";
import { calendlyList } from "@/services/calendly.service";
import { EMPTY_LIST_QUERY, spocListWhere } from "@/controller/spoc.controller";
import { notFound } from "@/utils/httpError";

/**
 * CASPA SPOC activity pop-up (view_spoc_csr_dashboard.php activityModalOverlay): one SPOC's
 * Comments · Tasks · Sales Status · Emails, opened from the grid's count cells.
 * Comments = SPOC notes; Tasks = work items on the SPOC; Sales Status = current + every change;
 * Emails = the hand-made "Email Sent" marks (CASPA s_emails) and the campaign mails it got.
 */
const name = (u: { firstName: string; lastName: string | null } | null) => (u ? `${u.firstName} ${u.lastName ?? ""}`.trim() : null);
const PERSON = { select: { firstName: true, lastName: true } } as const;

export const spocActivity = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const s = await prisma.clientSpoc.findFirst({
    where: { AND: [await spocListWhere(req, EMPTY_LIST_QUERY), { id }] },
    select: {
      id: true, firstName: true, lastName: true, designation: true, phone: true,
      salesStatus: { select: { label: true } },
      client: { select: { id: true, name: true } },
    },
  });
  if (!s) throw notFound("SPOC");
  const [notes, tasks, statusLog, marks, mails, calendly] = await Promise.all([
    prisma.clientNote.findMany({
      where: { spocId: id },
      select: { id: true, content: true, createdAt: true, editedAt: true, author: PERSON },
      orderBy: { createdAt: "desc" },
    }),
    prisma.workTask.findMany({
      where: { spocId: id },
      select: {
        id: true, kind: true, title: true, notes: true, dueAt: true, status: true, closeNote: true, closedAt: true, createdAt: true,
        assignee: PERSON, createdBy: PERSON,
      },
      orderBy: [{ dueAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
    }),
    prisma.clientActivity.findMany({
      where: { spocId: id, type: "SALES_STATUS_CHANGED" },
      select: { id: true, summary: true, createdAt: true, actor: PERSON },
      orderBy: { createdAt: "desc" },
    }),
    prisma.clientActivity.findMany({
      where: { spocId: id, type: "INTERACTION_LOGGED", meta: { path: ["kind"], equals: "email_mark" } },
      select: { id: true, summary: true, meta: true, createdAt: true, actor: PERSON },
      orderBy: { createdAt: "desc" },
    }),
    prisma.campaignRecipient.findMany({
      where: { spocId: id, campaign: { channel: "EMAIL" } },
      select: { id: true, status: true, sentAt: true, repliedAt: true, campaign: { select: { id: true, name: true } } },
      orderBy: [{ sentAt: { sort: "desc", nulls: "last" } }],
    }),
    calendlyList(s.phone),
  ]);
  res.json({
    success: true,
    data: {
      spoc: { id: s.id, name: `${s.firstName} ${s.lastName ?? ""}`.trim(), designation: s.designation, client: s.client },
      comments: notes.map((n) => ({ id: n.id, text: n.content, at: n.createdAt, editedAt: n.editedAt, by: name(n.author) })),
      tasks: tasks.map((t) => ({
        id: t.id, kind: t.kind, title: t.title, notes: t.notes, dueAt: t.dueAt, status: t.status, closeNote: t.closeNote,
        closedAt: t.closedAt, createdAt: t.createdAt, assignee: name(t.assignee), createdBy: name(t.createdBy),
      })),
      salesStatus: {
        current: s.salesStatus?.label ?? null,
        at: statusLog[0]?.createdAt ?? null,
        history: statusLog.map((a) => ({ id: a.id, change: a.summary, at: a.createdAt, by: name(a.actor) })),
      },
      emails: {
        marks: marks.map((m) => ({ id: m.id, status: (m.meta as { status?: string } | null)?.status ?? m.summary, at: m.createdAt, by: name(m.actor) ?? (m.meta as { by?: string } | null)?.by ?? null })),
        campaigns: mails.map((r) => ({ id: r.id, status: r.status, sentAt: r.sentAt, repliedAt: r.repliedAt, campaign: r.campaign })),
      },
      // CASPA: the Calendly meetings this SPOC booked, matched by mobile
      calendly,
    },
  });
};
