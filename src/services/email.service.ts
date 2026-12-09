// File: email.service.ts
// Path: src/services/email.service.ts
//
// Emails to people about their work (25 Nov 2026) — sent at the moment of an action (assignment,
// handover, someone leaving), never by a timer. Always after the database change is saved, never inside
// a transaction: a mail problem must not undo a reassignment. Only real mailboxes: placeholder accounts
// (…@legacy.sfjbs.invalid, *.invalid / example) are skipped.
//   WORK_EMAILS=0       switch these emails off
//   EMAIL_DRY_RUN=1     log instead of sending (tests)

import prisma from "@/utils/prisma/client";
import { sendMail } from "@/utils/mailer";
import { loggers } from "@/utils/logger";

const on = () => process.env.WORK_EMAILS !== "0" && !!process.env.SMTP_HOST;
const realMailbox = (e?: string | null) => !!e && /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(e) && !/\.invalid$|@example\.|\.example$/i.test(e);

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** a plain, readable email: title, lines, an optional button to the CRM */
export const workEmailHtml = (o: { title: string; lines: string[]; link?: string | null; button?: string }) => {
  const url = o.link && process.env.FRONTEND_URL ? `${process.env.FRONTEND_URL}${o.link}` : null;
  return `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:560px;color:#0f172a">
  <h2 style="margin:0 0 12px;font-size:18px;color:#1d4ed8">${esc(o.title)}</h2>
  ${o.lines.map((l) => `<p style="margin:0 0 8px;font-size:14px;line-height:1.5">${esc(l)}</p>`).join("")}
  ${url ? `<p style="margin:16px 0"><a href="${url}" style="background:#1d4ed8;color:#fff;padding:9px 16px;border-radius:8px;text-decoration:none;font-weight:600">${esc(o.button ?? "Open in the CRM")}</a></p>` : ""}
  <p style="margin:16px 0 0;font-size:12px;color:#64748b">SFJBS CRM · you get this because work was assigned to you or your team.</p>
</div>`;
};

/** email these users (fire-and-forget; failures are logged, never thrown) */
export const emailUsers = (userIds: string[], subject: string, html: string) => {
  const ids = [...new Set(userIds)].filter(Boolean);
  if (!ids.length) return;
  void (async () => {
    try {
      if (!on() && process.env.EMAIL_DRY_RUN !== "1") return;
      const users = await prisma.user.findMany({ where: { id: { in: ids }, isActive: true }, select: { email: true } });
      for (const u of users) {
        if (!realMailbox(u.email)) continue;
        if (process.env.EMAIL_DRY_RUN === "1") {
          loggers.info(`[email:dry-run] to=${u.email} subject="${subject}"`);
          continue;
        }
        await sendMail({ to: u.email, subject, html }).catch((e: Error) => loggers.error(`[email] ${u.email}: ${e.message}`));
      }
    } catch (e) {
      loggers.error(`[email] ${(e as Error).message}`);
    }
  })();
};
