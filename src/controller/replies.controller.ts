// File: replies.controller.ts
// Path: src/controller/replies.controller.ts
//
// CASPA's 💬 replies inbox (combined_spoc_dashboard.php waInboxOv / waChatPop, ?wa_ajax=replies,
// reply_draft, reply_save, reply_send, act=wareplies): the replies to OUR campaigns, for the person
// who owns them, with what we sent, an AI draft, save, send and "answered elsewhere / no reply".
//
// Ownership (CASPA: the SPOC is in her scope AND she is the sender on record): the SPOC is in the
// caller's scope and either the caller owns the SPOC or created the campaign. Super admin sees all.
// WhatsApp's rule: a free-text answer is only allowed within 24 hours of the contact's LAST message.
// "Send" never talks to a provider from here — it QUEUES the answer; n8n takes queued answers from
// /svc/replies/queued and reports back to /svc/replies/:id/result (same split as campaigns).

import { Request, Response } from "express";
import { z } from "zod";
import { Prisma, ReplyAnswerStatus } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { spocScopeWhere } from "@/services/scope.service";
import { logClientActivity } from "@/services/clientActivity.service";
import { ApiError, notFound } from "@/utils/httpError";
import { llm, LlmError, type LlmTool } from "@/services/ai/llm.service";
import { logAi } from "@/services/ai/audit.service";
import { budgetState } from "@/services/ai/cost.service";
import { lockAllows, sendLock } from "@/services/sendLock.service";
import { callsWaitingFor } from "@/controller/callPriority.controller";

const WINDOW_MS = 24 * 60 * 60 * 1000;
const USER = { select: { id: true, firstName: true, lastName: true } } as const;
const who = (u: { id: string; firstName: string; lastName: string } | null) => (u ? { id: u.id, name: `${u.firstName} ${u.lastName}`.trim() } : null);
type Raw = { text?: string; subject?: string; from?: string };

export const repliesQuery = z.object({
  status: z.enum(["open", "answerable", "queued", "done", "all"]).default("open"),
  channel: z.enum(["EMAIL", "WHATSAPP"]).optional(),
  days: z.coerce.number().int().min(1).max(3650).default(90),
  userId: z.string().optional(),
});

const ownerWhere = (req: Request, userId?: string): Prisma.CampaignRecipientWhereInput => {
  if (req.user.isSuperAdmin) return userId && userId !== "all" ? { OR: [{ spoc: { handlerId: userId } }, { campaign: { createdById: userId } }] } : {};
  const me = userId && userId !== "all" ? userId : req.user.id;
  return userId === "all" ? {} : { OR: [{ spoc: { handlerId: me } }, { campaign: { createdById: me } }] };
};

/** the reply events the caller may see */
const replyEvents = async (req: Request, extra: Prisma.MessageEventWhereInput, userId?: string, channel?: "EMAIL" | "WHATSAPP") =>
  prisma.messageEvent.findMany({
    where: {
      type: "REPLIED",
      ...extra,
      recipient: { ...ownerWhere(req, userId), spoc: await spocScopeWhere(req.user, req.scope!), ...(channel && { campaign: { channel } }) },
    },
    orderBy: { at: "desc" },
    take: 2000,
    select: {
      id: true, at: true, raw: true,
      answer: { select: { id: true, status: true, draft: true, aiDrafted: true, draftedAt: true, sentText: true, queuedAt: true, sentAt: true, error: true, handledAt: true, handledBy: USER } },
      recipient: {
        select: {
          id: true, stage: true, subject: true, body: true, sentAt: true, email: true, phone: true, senderEmail: true, spocId: true,
          campaign: { select: { id: true, name: true, channel: true, createdBy: USER } },
          spoc: {
            select: {
              id: true, firstName: true, lastName: true, designation: true, phone: true, email: true,
              handler: USER, client: { select: { id: true, name: true } },
            },
          },
        },
      },
    },
  });

type Ev = Awaited<ReturnType<typeof replyEvents>>[number];

/** WhatsApp 24 h: from the contact's LAST WhatsApp reply (any campaign) */
const lastInboundBySpoc = async (spocIds: string[]) => {
  const out = new Map<string, Date>();
  if (!spocIds.length) return out;
  const rows = await prisma.messageEvent.groupBy({
    by: ["recipientId"],
    where: { type: "REPLIED", recipient: { spocId: { in: spocIds }, campaign: { channel: "WHATSAPP" } } },
    _max: { at: true },
  });
  const recips = await prisma.campaignRecipient.findMany({ where: { id: { in: rows.map((r) => r.recipientId) } }, select: { id: true, spocId: true } });
  const spocOf = new Map(recips.map((r) => [r.id, r.spocId]));
  for (const r of rows) {
    const s = spocOf.get(r.recipientId); const at = r._max.at;
    if (s && at && (!out.get(s) || at > out.get(s)!)) out.set(s, at);
  }
  return out;
};

const shape = (e: Ev, lastIn: Map<string, Date>, now: number) => {
  const raw = (e.raw ?? {}) as Raw;
  const r = e.recipient;
  const isWa = r.campaign.channel === "WHATSAPP";
  const last = isWa ? (lastIn.get(r.spocId) ?? e.at) : null;
  const closesAt = last ? new Date(last.getTime() + WINDOW_MS) : null;
  const status: ReplyAnswerStatus = e.answer?.status ?? "OPEN";
  return {
    eventId: e.id,
    at: e.at,
    channel: r.campaign.channel,
    text: raw.text ?? null,
    subject: raw.subject ?? null,
    from: raw.from ?? null,
    campaign: { id: r.campaign.id, name: r.campaign.name, createdBy: who(r.campaign.createdBy) },
    sent: { stage: r.stage, at: r.sentAt, subject: r.subject, body: r.body ? r.body.slice(0, 4000) : null, to: isWa ? r.phone : r.email, from: r.senderEmail },
    spoc: {
      id: r.spoc.id, name: `${r.spoc.firstName} ${r.spoc.lastName ?? ""}`.trim(), designation: r.spoc.designation,
      phone: r.spoc.phone, email: r.spoc.email, owner: who(r.spoc.handler),
    },
    client: r.spoc.client,
    window: isWa ? { closesAt, open: !!closesAt && closesAt.getTime() > now } : null,
    status,
    answer: e.answer ? { ...e.answer, handledBy: who(e.answer.handledBy) } : null,
  };
};
export type ReplyRow = ReturnType<typeof shape>;

/** GET /replies */
export const listReplies = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof repliesQuery>;
  const since = new Date(Date.now() - q.days * 86_400_000);
  const events = await replyEvents(req, { at: { gte: since } }, q.userId, q.channel);
  const lastIn = await lastInboundBySpoc([...new Set(events.map((e) => e.recipient.spocId))]);
  const now = Date.now();
  const all = events.map((e) => shape(e, lastIn, now));
  const answerable = (r: ReplyRow) => (r.status === "OPEN" || r.status === "FAILED") && (!r.window || r.window.open);
  const pick = {
    open: (r: ReplyRow) => r.status === "OPEN" || r.status === "FAILED",
    answerable,
    queued: (r: ReplyRow) => r.status === "QUEUED",
    done: (r: ReplyRow) => ["SENT", "ANSWERED", "NO_REPLY"].includes(r.status),
    all: () => true,
  }[q.status];
  res.json({
    success: true,
    data: {
      rows: all.filter(pick),
      counts: {
        all: all.length,
        open: all.filter((r) => r.status === "OPEN" || r.status === "FAILED").length,
        answerable: all.filter(answerable).length,
        queued: all.filter((r) => r.status === "QUEUED").length,
        done: all.filter((r) => ["SENT", "ANSWERED", "NO_REPLY"].includes(r.status)).length,
        email: all.filter((r) => r.channel === "EMAIL").length,
        whatsapp: all.filter((r) => r.channel === "WHATSAPP").length,
      },
    },
  });
};

/** one reply the caller may act on, as a row */
const loadOne = async (req: Request) => {
  const id = String(req.params.eventId);
  const [e] = await replyEvents(req, { id }, "all");
  if (!e) throw notFound("Reply");
  const lastIn = await lastInboundBySpoc([e.recipient.spocId]);
  return { e, row: shape(e, lastIn, Date.now()) };
};

const upsertAnswer = (e: Ev, tenantId: string, data: Omit<Prisma.ReplyAnswerUncheckedCreateInput, "tenantId" | "eventId" | "recipientId">) =>
  prisma.replyAnswer.upsert({
    where: { eventId: e.id },
    create: { tenantId, eventId: e.id, recipientId: e.recipient.id, ...data },
    update: data,
  });

export const saveDraftBody = z.object({ text: z.string().max(4000) });

/** PUT /replies/:eventId/draft — save the (edited) draft */
export const saveDraft = async (req: Request, res: Response) => {
  const { e, row } = await loadOne(req);
  if (row.status === "QUEUED" || row.status === "SENT") throw ApiError(409, "This reply has already been answered", "ALREADY_ANSWERED");
  const { text } = req.validatedBody as z.infer<typeof saveDraftBody>;
  await upsertAnswer(e, req.user.tenantId, { draft: text, draftedAt: new Date(), handledById: req.user.id });
  res.json({ success: true });
};

const DRAFT_TOOL: LlmTool = {
  name: "draft_reply",
  description: "The reply to send back to the contact.",
  input_schema: {
    type: "object",
    properties: { text: { type: "string", description: "The reply text, ready to send." } },
    required: ["text"],
  },
};
const DRAFT_SYSTEM = `You write replies for a salesperson at SFJBS, an Indian company that runs CSR skilling programmes and talent / staffing services for corporates and institutions.
You get the campaign message we sent, and the contact's reply. Write the salesperson's answer:
- answer what they actually said; if they asked for details, give a short useful answer and offer a call or meeting;
- if they are not interested or asked to stop, thank them politely and confirm we will not message again;
- plain, warm, professional Indian business English; no invented facts, prices, names or dates;
- WhatsApp: 1-4 short sentences, no subject, no markdown. Email: a short email body with a greeting and a sign-off placeholder "[Your name]".
Answer only with the draft_reply tool.`;

/** POST /replies/:eventId/ai-draft — CASPA reply_draft */
export const aiDraft = async (req: Request, res: Response) => {
  const { e, row } = await loadOne(req);
  if ((await budgetState()).exhausted) throw ApiError(429, "The AI budget for this month is used up", "AI_BUDGET");
  const strip = (s: string | null) => (s ?? "").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const user = [
    `Channel: ${row.channel === "WHATSAPP" ? "WhatsApp" : "Email"}`,
    `Contact: ${row.spoc.name}${row.spoc.designation ? `, ${row.spoc.designation}` : ""} at ${row.client.name}`,
    `What we sent (${row.sent.stage}):${row.sent.subject ? `\nSubject: ${row.sent.subject}` : ""}\n${strip(row.sent.body).slice(0, 3000) || "(not recorded)"}`,
    `Their reply:${row.subject ? `\nSubject: ${row.subject}` : ""}\n${(row.text ?? "").slice(0, 3000) || "(empty)"}`,
  ].join("\n\n");
  const startedAt = Date.now();
  try {
    const out = await llm().call({ system: DRAFT_SYSTEM, user, tools: [DRAFT_TOOL] });
    const text = String((out.input as { text?: string }).text ?? "").trim().slice(0, 4000);
    if (!text) throw new LlmError("The AI gave an empty draft", "no_tool", out.usage, out.model);
    await upsertAnswer(e, req.user.tenantId, { draft: text, aiDrafted: true, draftedAt: new Date(), handledById: req.user.id });
    await logAi({ user: req.user, mode: "COMMAND", usageMode: null, input: `reply draft for ${row.spoc.name}`, tier: "llm", outcome: "success", action: "reply_draft", model: out.model, usage: out.usage, startedAt });
    res.json({ success: true, data: { draft: text } });
  } catch (err) {
    if (err instanceof LlmError) {
      await logAi({ user: req.user, mode: "COMMAND", usageMode: null, input: `reply draft for ${row.spoc.name}`, tier: "llm", outcome: "error", action: "reply_draft", model: err.model ?? null, usage: err.usage ?? null, startedAt });
      throw ApiError(err.code === "not_configured" ? 503 : 502, err.message, "AI_FAILED");
    }
    throw err;
  }
};

export const sendBody = z.object({ text: z.string().trim().min(1).max(4000) });

/** POST /replies/:eventId/send — CASPA reply_send: queue the answer for n8n */
export const sendReply = async (req: Request, res: Response) => {
  const { e, row } = await loadOne(req);
  if (row.status === "QUEUED" || row.status === "SENT") throw ApiError(409, "This reply has already been answered", "ALREADY_ANSWERED");
  if (row.window && !row.window.open)
    throw ApiError(409, "WhatsApp's 24-hour window is closed — the contact has to message again before a free-text answer can go", "WINDOW_CLOSED");
  if (row.channel === "WHATSAPP" ? !row.sent.to && !row.spoc.phone : !row.sent.to && !row.spoc.email)
    throw ApiError(400, "No number / address to answer on", "NO_CONTACT");
  const { text } = req.validatedBody as z.infer<typeof sendBody>;
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.replyAnswer.upsert({
      where: { eventId: e.id },
      create: { tenantId: req.user.tenantId, eventId: e.id, recipientId: e.recipient.id, status: "QUEUED", draft: text, sentText: text, queuedAt: now, error: null, handledById: req.user.id, handledAt: now },
      update: { status: "QUEUED", sentText: text, queuedAt: now, error: null, handledById: req.user.id, handledAt: now },
    });
    await logClientActivity(tx, {
      clientId: row.client.id, spocId: row.spoc.id, actorId: req.user.id, type: "INTERACTION_LOGGED",
      summary: `Answered ${row.spoc.name}'s ${row.channel === "WHATSAPP" ? "WhatsApp" : "email"} reply: ${text.slice(0, 140)}`,
      meta: { eventId: e.id, channel: row.channel },
    });
  });
  res.json({ success: true, data: { status: "QUEUED" } });
};

export const markBody = z.object({ act: z.enum(["answered", "no_reply", "reopen"]) });

/** POST /replies/:eventId/mark — answered elsewhere / nothing to answer / reopen */
export const markReply = async (req: Request, res: Response) => {
  const { e, row } = await loadOne(req);
  const { act } = req.validatedBody as z.infer<typeof markBody>;
  if (row.status === "QUEUED" || row.status === "SENT") throw ApiError(409, "Already sent from the CRM", "ALREADY_ANSWERED");
  const status: ReplyAnswerStatus = act === "answered" ? "ANSWERED" : act === "no_reply" ? "NO_REPLY" : "OPEN";
  await upsertAnswer(e, req.user.tenantId, { status, handledById: req.user.id, handledAt: new Date() });
  res.json({ success: true, data: { status } });
};

// ── service side (n8n) ──────────────────────────────────────────────────────────

/** GET /svc/replies/queued — the answers waiting to be sent */
export const svcQueuedReplies = async (_req: Request, res: Response) => {
  const rows = await prisma.replyAnswer.findMany({
    where: { status: "QUEUED" },
    orderBy: { queuedAt: "asc" },
    take: 200,
    select: {
      id: true, tenantId: true, sentText: true, queuedAt: true,
      event: { select: { at: true, raw: true } },
      recipient: {
        select: {
          email: true, phone: true, senderEmail: true, providerMessageId: true, subject: true,
          campaign: { select: { id: true, channel: true } },
          spoc: { select: { id: true, email: true, phone: true } },
        },
      },
    },
  });
  // 🔒 test lock: only the numbers / addresses named on the server
  const lock = sendLock();
  const toOf = (r: (typeof rows)[number]) => (r.recipient.campaign.channel === "WHATSAPP" ? (r.recipient.phone ?? r.recipient.spoc.phone) : (r.recipient.email ?? r.recipient.spoc.email));
  res.json({
    success: true,
    data: rows.filter((r) => lockAllows(lock, r.recipient.campaign.channel, toOf(r))).map((r) => ({
      id: r.id,
      tenantId: r.tenantId,
      channel: r.recipient.campaign.channel,
      to: toOf(r),
      from: r.recipient.senderEmail,
      subject: r.recipient.campaign.channel === "EMAIL" ? `Re: ${(r.event.raw as Raw | null)?.subject ?? r.recipient.subject ?? ""}`.trim() : null,
      text: r.sentText,
      inReplyTo: r.recipient.providerMessageId,
      campaignId: r.recipient.campaign.id,
      spocId: r.recipient.spoc.id,
      queuedAt: r.queuedAt,
    })),
  });
};

export const svcResultBody = z.object({
  ok: z.boolean(),
  providerMessageId: z.string().max(300).optional(),
  error: z.string().max(2000).optional(),
});

/** POST /svc/replies/:id/result */
export const svcReplyResult = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const b = req.validatedBody as z.infer<typeof svcResultBody>;
  const a = await prisma.replyAnswer.findUnique({ where: { id }, select: { status: true } });
  if (!a) throw notFound("Reply answer");
  if (a.status !== "QUEUED") throw ApiError(409, `Answer is ${a.status}`, "NOT_QUEUED");
  await prisma.replyAnswer.update({
    where: { id },
    data: b.ok
      ? { status: "SENT", sentAt: new Date(), providerMessageId: b.providerMessageId ?? null, error: null }
      : { status: "FAILED", error: b.error ?? "Not sent" },
  });
  res.json({ success: true });
};

const unanswered: Prisma.MessageEventWhereInput = { OR: [{ answer: null }, { answer: { status: { in: ["OPEN", "FAILED"] } } }] };

/** the 🤖 Bot Room's "Replies to answer": MY WhatsApp replies of the last 7 days that can still be answered — the rows
 *  GET /replies?status=answerable&channel=WHATSAPP&days=7&userId=<me> lists (needs req.scope of spocs.read) */
export const waRepliesToAnswer = async (req: Request) => {
  const events = await prisma.messageEvent.findMany({
    where: {
      type: "REPLIED",
      at: { gte: new Date(Date.now() - 7 * 86_400_000) },
      ...unanswered,
      recipient: { ...ownerWhere(req, req.user.id), spoc: await spocScopeWhere(req.user, req.scope!), campaign: { channel: "WHATSAPP" } },
    },
    select: { at: true, recipient: { select: { spocId: true } } },
  });
  const lastIn = await lastInboundBySpoc([...new Set(events.map((e) => e.recipient.spocId))]);
  return events.filter((e) => (lastIn.get(e.recipient.spocId) ?? e.at).getTime() + WINDOW_MS > Date.now()).length;
};

/** GET /replies/waiting — CASPA's "🔔 N things waiting for you" (polled every 2 min): MY answerable
 *  replies, MY call-priority SPOCs not called yet, MY overdue tasks. Always the caller's own. */
export const waiting = async (req: Request, res: Response) => {
  const since = new Date(Date.now() - 7 * 86_400_000);
  const [events, calls, overdue] = await Promise.all([
    prisma.messageEvent.findMany({
      where: {
        type: "REPLIED",
        at: { gte: since },
        ...unanswered,
        recipient: { OR: [{ spoc: { handlerId: req.user.id } }, { campaign: { createdById: req.user.id } }] },
      },
      select: { at: true, recipient: { select: { spocId: true, campaign: { select: { channel: true } } } } },
    }),
    callsWaitingFor(req),
    prisma.workTask.count({ where: { assigneeId: req.user.id, status: "OPEN", dueAt: { lt: new Date() } } }),
  ]);
  const lastIn = await lastInboundBySpoc([...new Set(events.filter((e) => e.recipient.campaign.channel === "WHATSAPP").map((e) => e.recipient.spocId))]);
  const now = Date.now();
  const replies = events.filter((e) => e.recipient.campaign.channel === "EMAIL" || (lastIn.get(e.recipient.spocId) ?? e.at).getTime() + WINDOW_MS > now).length;
  res.json({ success: true, data: { replies, calls, overdueTasks: overdue } });
};
