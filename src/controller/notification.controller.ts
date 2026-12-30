// controller/notification.controller.ts
import { Request, Response } from "express";
import prisma from "@/utils/prisma/client";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { ApiError } from "@/utils/httpError";
import { createAuditLog } from "@/services/auditLogs.service";

// GET /notifications
export const getNotifications = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id;
    const {
      isRead,
      page = "1",
      limit = "20",
    } = req.query as Record<string, string>;

    const take = Math.min(Math.max(parseInt(limit) || 20, 1), 50);
    const skip = (Math.max(parseInt(page) || 1, 1) - 1) * take;

    const where: any = { userId };
    if (isRead !== undefined) where.isRead = isRead === "true";

    const [total, notifications] = await Promise.all([
      prisma.notification.count({ where }),
      prisma.notification.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take,
        select: {
          id: true,
          type: true,
          severity: true,
          title: true,
          body: true,
          link: true,
          referenceId: true,
          referenceType: true,
          isRead: true,
          readAt: true,
          priority: true,
          createdAt: true,
        },
      }),
    ]);

    res.json({
      success: true,
      data: notifications,
      meta: {
        total,
        unread: await prisma.notification.count({
          where: { userId, isRead: false },
        }),
        page: parseInt(page),
        limit: take,
        pages: Math.ceil(total / take),
      },
    });
  } catch (err) {
    console.error("getNotifications:", err);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch notifications" });
  }
};

// PATCH /notifications/:id/read
export const markAsRead = async (req: Request, res: Response) => {
  try {
    const { id } = req.validatedParams;
    const userId = req.user!.id;

    const notification = await prisma.notification.findFirst({
      where: { id, userId },
    });

    if (!notification) {
      res
        .status(404)
        .json({ success: false, message: "Notification not found" });
      return;
    }

    await prisma.notification.update({
      where: { id },
      data: { isRead: true, readAt: new Date() },
    });

    res.json({ success: true, message: "Marked as read" });
  } catch (err) {
    console.error("markAsRead:", err);
    res.status(500).json({ success: false, message: "Failed to mark as read" });
  }
};

// PATCH /notifications/read-all
export const markAllAsRead = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id;

    // a must-read notice is cleared one by one with "Got it", never in bulk
    await prisma.notification.updateMany({
      where: { userId, isRead: false, priority: false },
      data: { isRead: true, readAt: new Date() },
    });

    res.json({ success: true, message: "All notifications marked as read" });
  } catch (err) {
    console.error("markAllAsRead:", err);
    res
      .status(500)
      .json({ success: false, message: "Failed to mark all as read" });
  }
};

// DELETE /notifications/:id
export const deleteNotification = async (req: Request, res: Response) => {
  try {
    const { id } = req.validatedParams;
    const userId = req.user!.id;

    const notification = await prisma.notification.findFirst({
      where: { id, userId },
    });

    if (!notification) {
      res
        .status(404)
        .json({ success: false, message: "Notification not found" });
      return;
    }
    if (notification.priority && !notification.isRead) {
      res.status(409).json({ success: false, message: "A must-read notice can't be deleted before you've read it — press “Got it” first." });
      return;
    }

    await prisma.notification.delete({ where: { id } });
    res.json({ success: true, message: "Notification deleted" });
  } catch (err) {
    console.error("deleteNotification:", err);
    res
      .status(500)
      .json({ success: false, message: "Failed to delete notification" });
  }
};

// DELETE /notifications — clear all read
export const clearReadNotifications = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id;

    const { count } = await prisma.notification.deleteMany({
      where: { userId, isRead: true },
    });

    res.json({ success: true, message: `Cleared ${count} notifications` });
  } catch (err) {
    console.error("clearReadNotifications:", err);
    res
      .status(500)
      .json({ success: false, message: "Failed to clear notifications" });
  }
};

// ── must-read (25 Dec 2026) ───────────────────────────────────────────────────

const noticeSelect = {
  id: true, type: true, severity: true, title: true, body: true, link: true,
  referenceId: true, referenceType: true, isRead: true, readAt: true, priority: true, createdAt: true,
} as const;

// GET /notifications/must-read — what the login pop-up shows: every unread must-read notice
// (oldest first: they are read in the order they were sent), then the latest few others
export const getMustRead = async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const [priority, latest, unread] = await Promise.all([
    prisma.notification.findMany({ where: { userId, isRead: false, priority: true }, orderBy: { createdAt: "asc" }, take: 20, select: noticeSelect }),
    prisma.notification.findMany({ where: { userId, isRead: false, priority: false }, orderBy: { createdAt: "desc" }, take: 5, select: noticeSelect }),
    prisma.notification.count({ where: { userId, isRead: false, priority: false } }),
  ]);
  // who sent each notice (a notice's reference is its sender)
  const senderIds = [...new Set(priority.concat(latest).filter((n) => n.type === "NOTICE").map((n) => n.referenceId))];
  const senders = senderIds.length
    ? await prisma.user.findMany({ where: { id: { in: senderIds } }, select: { id: true, firstName: true, lastName: true } })
    : [];
  const nameOf = new Map(senders.map((u) => [u.id, [u.firstName, u.lastName].filter(Boolean).join(" ")]));
  const withFrom = <T extends { type: string; referenceId: string }>(n: T) => ({ ...n, from: n.type === "NOTICE" ? nameOf.get(n.referenceId) ?? null : null });
  res.json({ success: true, data: { priority: priority.map(withFrom), latest: latest.map(withFrom), unread } });
};

const noticeBody = z.object({
  title: z.string().trim().min(1, "Give it a title").max(140),
  body: z.string().trim().max(2000).optional(),
  priority: z.boolean().default(false),
  // N3 (26 Dec): where "Open" takes them — a page in the app (/clients/…, /spocs/…, /reports?…)
  // or a web address. Nothing else: no javascript:, no //other-host, no data:.
  link: z
    .string()
    .trim()
    .max(500)
    .refine((v) => (/^\/(?!\/)[^\s]*$/.test(v) && !/^\/\\/.test(v)) || /^https?:\/\/[^\s]+$/i.test(v), "A link is a page in the app (starting with /) or a web address (https://…)")
    .optional(),
  to: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("people"), userIds: z.array(z.string().uuid()).min(1).max(500) }),
    z.object({ kind: z.literal("team") }),
    z.object({ kind: z.literal("role"), roleIds: z.array(z.string().uuid()).min(1).max(20) }),
    z.object({ kind: z.literal("everyone") }),
  ]),
});
export const noticeBodySchema = noticeBody;

// POST /notifications/notices (notices.send) — one notification per active recipient, never to the sender
export const sendNotice = async (req: Request, res: Response) => {
  const b = req.body as z.infer<typeof noticeBody>;
  const me = req.user!;
  const to = b.to;
  const where: Prisma.UserWhereInput = {
    isActive: true,
    id: { not: me.id },
    ...(to.kind === "people" && { id: { in: to.userIds, not: me.id } }),
    // my team: people who report to me or whose team lead I am
    ...(to.kind === "team" && { OR: [{ reportingToId: me.id }, { teamLeadId: me.id }] }),
    ...(to.kind === "role" && { roleId: { in: to.roleIds } }),
  };
  const people = await prisma.user.findMany({ where, select: { id: true } });
  if (!people.length) throw ApiError(400, to.kind === "team" ? "Nobody reports to you yet." : "Nobody to send it to.", "NO_RECIPIENTS");
  await prisma.notification.createMany({
    data: people.map((p) => ({
      userId: p.id,
      type: "NOTICE" as const,
      severity: b.priority ? ("WARNING" as const) : ("INFO" as const),
      title: b.title,
      body: b.body ?? null,
      link: b.link || null,
      referenceId: me.id,
      referenceType: "USER" as const,
      priority: b.priority,
    })),
  });
  await createAuditLog({
    actorId: me.id,
    action: "CREATE",
    module: "notice",
    recordId: me.id,
    newData: { title: b.title, priority: b.priority, link: b.link ?? null, to: to.kind, recipients: people.length },
    req,
  });
  res.status(201).json({ success: true, data: { sent: people.length } });
};
