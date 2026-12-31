// File: reminder.service.ts
// Path: src/services/reminder.service.ts
//
// Reminders in the notification bell (31 Dec 2026): a meeting 30 minutes before it starts (the same as the web toast and
// the phone app), a follow-up / task when it is due. One whose day is known but not its time (saved as 00:00) comes at 9:00.
//
// No timer here: the server sleeps when nobody uses it. Google Cloud Scheduler calls POST /svc/reminders/run every few
// minutes (docs/REMINDERS.md). A call that comes late still works: a follow-up is reminded up to a day late, a meeting
// until it starts; anything older stays quiet, so hundreds of old open meetings never flood the bell.
//
// Said once: the bell itself is the memory. The link carries the task's id, and a reminder made since the reminder time
// means "already said". A meeting moved to a later time has a later reminder time, so it is reminded again.

import type { WorkTaskKind } from "@prisma/client";
import prisma from "@/utils/prisma/client";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const IST = 330 * MIN;
export const MEETING_BEFORE_MIN = 30;
const MORNING = 9 * HOUR; // for a day without a time
const OVER = new Set(["Completed", "Cancelled", "Rescheduled"]);
const LOCK = 7_301_231; // any fixed number: one run at a time

/** saved as midnight in India: the day is known, the time is not */
const dayOnly = (due: Date) => (due.getTime() + IST) % DAY === 0;

/** from when until when this one is worth a reminder */
export const remindBetween = (kind: WorkTaskKind, due: Date): { from: number; until: number } => {
  const at = due.getTime();
  if (dayOnly(due)) return { from: at + MORNING, until: at + DAY };
  return kind === "MEETING" ? { from: at - MEETING_BEFORE_MIN * MIN, until: at } : { from: at, until: at + DAY };
};

const clock = (d: Date) => d.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" });
const istDate = (ms: number) => new Date(ms + IST).toISOString().slice(0, 10);

/** the bell line: "Meeting in 25 minutes", "Call due now", "Follow-up was due yesterday, 6:00 pm" */
export const remindTitle = (kind: WorkTaskKind, due: Date, now: number): string => {
  const what = kind === "MEETING" ? "Meeting" : kind === "CALL" ? "Call" : "Follow-up";
  if (dayOnly(due)) return `${what} today`;
  const mins = Math.round((due.getTime() - now) / MIN);
  if (kind === "MEETING") return mins <= 1 ? "Meeting starting now" : `Meeting in ${mins} minutes`;
  if (mins >= -15) return `${what} due now`;
  return `${what} was due ${istDate(due.getTime()) === istDate(now) ? "" : "yesterday, "}${clock(due)}`;
};

export const runReminders = async (at = new Date()): Promise<{ due: number; sent: number; busy?: true }> => {
  const now = at.getTime();
  return prisma.$transaction(
    async (tx) => {
      // two calls at the same moment must not both find "not said yet"
      const [lock] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(${LOCK}::bigint) AS ok`;
      if (!lock?.ok) return { due: 0, sent: 0, busy: true as const };

      const tasks = await tx.workTask.findMany({
        where: {
          status: { not: "DONE" },
          dueAt: { gte: new Date(now - DAY), lte: new Date(now + MEETING_BEFORE_MIN * MIN) },
          client: { deletedAt: null },
        },
        select: {
          id: true, tenantId: true, kind: true, title: true, dueAt: true, createdAt: true, assigneeId: true, clientId: true, spocId: true,
          client: { select: { name: true } },
          spoc: { select: { firstName: true, lastName: true } },
          meeting: { select: { sfjAttendeeIds: true, meetingStatus: true } },
        },
      });
      const due = tasks
        .filter((t) => !OVER.has(t.meeting?.meetingStatus ?? ""))
        .map((t) => ({ ...t, dueAt: t.dueAt!, ...remindBetween(t.kind, t.dueAt!) }))
        .filter((t) => t.from <= now && now < t.until)
        // written down after its own reminder time (a call logged late): the person just had it in their hands
        .filter((t) => (t.kind === "MEETING" && !dayOnly(t.dueAt)) || t.createdAt.getTime() < t.from);
      if (!due.length) return { due: 0, sent: 0 };

      const wanted = due.flatMap((t) => {
        const page = t.spocId ? `/spocs/${t.spocId}` : `/clients/${t.clientId}`;
        const link = `${page}?${t.spocId ? "" : `tab=${t.kind === "MEETING" ? "meetings" : "activity"}&`}task=${t.id}${t.spocId ? `#${t.kind === "MEETING" ? "meetings" : "activity"}` : ""}`;
        const who = [t.assigneeId, ...(t.meeting?.sfjAttendeeIds ?? [])];
        return [...new Set(who)].map((userId) => ({ t, userId, link }));
      });
      const [people, said] = await Promise.all([
        tx.user.findMany({ where: { id: { in: wanted.map((w) => w.userId) }, isActive: true }, select: { id: true, tenantId: true } }),
        tx.notification.findMany({
          where: { type: "REMINDER", userId: { in: wanted.map((w) => w.userId) }, createdAt: { gte: new Date(now - DAY - HOUR) } },
          select: { userId: true, link: true, createdAt: true },
        }),
      ]);
      const tenantOf = new Map(people.map((p) => [p.id, p.tenantId]));
      const rows = wanted.filter(
        ({ t, userId, link }) =>
          tenantOf.get(userId) === t.tenantId &&
          !said.some((n) => n.userId === userId && n.link === link && n.createdAt.getTime() >= t.from),
      );
      if (rows.length)
        await tx.notification.createMany({
          data: rows.map(({ t, userId, link }) => ({
            userId,
            type: "REMINDER" as const,
            title: remindTitle(t.kind, t.dueAt, now),
            body: [t.title, t.client.name, t.spoc && [t.spoc.firstName, t.spoc.lastName].filter(Boolean).join(" "), !dayOnly(t.dueAt) && clock(t.dueAt)]
              .filter(Boolean)
              .join(" · "),
            link,
            referenceId: t.spocId ?? t.clientId,
            referenceType: t.spocId ? ("SPOC" as const) : ("CLIENT" as const),
            createdAt: at, // our clock, the one `from` is compared with
          })),
        });
      return { due: due.length, sent: rows.length };
    },
    { maxWait: 15_000, timeout: 20_000 },
  );
};
