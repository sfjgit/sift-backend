// File: waBotroom.controller.ts
// Path: src/controller/waBotroom.controller.ts
//
// G10 — CASPA's 🤖 Bot Room in the team screen (view_spoc_csr_dashboard.php ?api=wa_camp_approval&act=botroom, the
// PERSONAL version of 11 Dec 2026): "what your WhatsApp team did for you". Every robot talks about THIS person's own
// WhatsApp work only — read-only, real data only, nothing invented:
//   Outreach   today: sent / delivered / read; my campaigns waiting for approval
//   Replies    today and last 7 days: my contacts who replied; how many still wait for my answer
//   Retry      last 7 days: my messages sent again after they failed; failed this week
//   Follow-up  last 7 days: another message to a contact I had already messaged
//   Watcher    today: my failed messages; the most common reason this week
//   Radar      yesterday's and this week's totals
//   Creator    my campaigns with no message yet (sift: a WhatsApp campaign always has its message, so normally none)
//   Emovur / PayPerWA / SmartPing   the provider copies of the templates of my campaigns (approved / waiting / rejected)
// Plus the feed: my last 7 days — replied / read / delivered / failed / sent per message, my campaigns' approvals, and
// provider approvals of my templates — newest first, 14 lines.
// Not in sift (they live in the WhatsApp bots' own tables, which are not connected to sift yet): whether a bot is
// working right now (wa_agent_runs), the Critic's quality scores, the Courier's packs and the Portal Runner's portal work.
// Those robots say so instead of inventing a state.

import { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { waRepliesToAnswer } from "@/controller/replies.controller";

const IST_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
/** midnight India time, n days before today */
const istMidnight = (daysBack = 0) => {
  const d = new Date(Date.now() + IST_MS);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - IST_MS - daysBack * DAY_MS);
};
const rawStr = (raw: Prisma.JsonValue | null | undefined, k: string) =>
  raw && typeof raw === "object" && !Array.isArray(raw) && typeof (raw as Record<string, unknown>)[k] === "string"
    ? ((raw as Record<string, unknown>)[k] as string)
    : "";
const PROVIDERS = { emovur: "Emovur", payperwa: "PayPerWA", smartping: "SmartPing" } as const;
type Prov = keyof typeof PROVIDERS;

type FeedLine = { at: string; bot: string; icon: string; text: string; status: "ok" | "wait" | "bad" };
type Bot = { state: "working" | "waiting" | "idle" | "alarm" | "off"; metric: string; last: string; say: string };

export const waBotroom = async (req: Request, res: Response) => {
  const uid = req.user.id;
  const tenantId = req.user.tenantId;
  const today = istMidnight(0);
  const yesterday = istMidnight(1);
  const week = istMidnight(6); // CASPA: CURDATE() - INTERVAL 6 DAY
  const month = new Date(Date.now() - 30 * DAY_MS);

  const toAnswer = await waRepliesToAnswer(req);
  // my WhatsApp messages of the last 30 days (the older ones only to tell a retry / follow-up from a first message)
  const recs = await prisma.campaignRecipient.findMany({
    where: {
      campaign: { tenantId, channel: "WHATSAPP", createdById: uid },
      OR: [{ sentAt: { gte: month } }, { status: "FAILED", createdAt: { gte: month } }],
    },
    take: 20_000,
    select: {
      spocId: true, phone: true, status: true, sentAt: true, createdAt: true, deliveredAt: true, openedAt: true, repliedAt: true,
      spoc: { select: { firstName: true, lastName: true } },
      campaign: { select: { waProgrammeId: true, waTemplateId: true, waProgramme: { select: { name: true } }, name: true } },
      events: { where: { type: "FAILED" }, select: { raw: true }, take: 1 },
    },
  });
  type L = {
    spocId: string; who: string; about: string; prog: string; at: Date; failed: boolean; reason: string;
    deliveredAt: Date | null; readAt: Date | null; repliedAt: Date | null; step: "first" | "followup" | "retry";
  };
  const lines: L[] = recs.map((r) => ({
    spocId: r.spocId,
    who: [r.spoc.firstName, r.spoc.lastName].filter(Boolean).join(" ").trim() || `…${String(r.phone ?? "").slice(-4)}`,
    about: r.campaign.waProgramme?.name || r.campaign.name || "",
    prog: r.campaign.waProgrammeId ?? r.campaign.waTemplateId ?? r.campaign.name,
    at: r.sentAt ?? r.createdAt,
    failed: r.status === "FAILED",
    reason: r.status === "FAILED" ? rawStr(r.events[0]?.raw, "reason") || "unknown" : "",
    deliveredAt: r.deliveredAt ?? r.openedAt ?? r.repliedAt,
    readAt: r.openedAt,
    repliedAt: r.repliedAt,
    step: "first",
  }));
  // the step of each message for its contact, as G5 WhatsApp Report: the same message again after a failure = retry,
  // another message after an earlier one = follow-up
  const per = new Map<string, L[]>();
  for (const l of lines) per.set(l.spocId, [...(per.get(l.spocId) ?? []), l]);
  for (const ls of per.values()) {
    ls.sort((a, b) => a.at.getTime() - b.at.getTime());
    ls.forEach((l, i) => {
      const prev = ls[i - 1];
      l.step = !prev ? "first" : prev.prog === l.prog && prev.failed ? "retry" : "followup";
    });
  }

  const agg = (from: Date, to?: Date) => {
    const t = { sent: 0, delivered: 0, read: 0, replied: 0, failed: 0 };
    for (const l of lines) {
      if (l.at < from || (to && l.at >= to)) continue;
      if (l.failed) {
        t.failed++;
        continue;
      }
      t.sent++;
      if (l.deliveredAt) t.delivered++;
      if (l.readAt) t.read++;
      if (l.repliedAt) t.replied++;
    }
    return t;
  };
  const tToday = agg(today);
  const t7 = agg(week);
  const tY = agg(yesterday, today);
  const inWeek = lines.filter((l) => l.at >= week);
  const reasons = new Map<string, number>();
  for (const l of inWeek) if (l.failed) reasons.set(l.reason.slice(0, 120), (reasons.get(l.reason.slice(0, 120)) ?? 0) + 1);
  const top = [...reasons].sort((a, b) => b[1] - a[1])[0];

  // my campaigns in the WhatsApp approval chain (incl. the e-mail-born ones I sent)
  const appr = await prisma.waCampaignApproval.findMany({
    where: { tenantId, createdById: uid },
    orderBy: { createdAt: "desc" },
    take: 30,
    select: {
      status: true, spocCount: true, createdAt: true, l1At: true, l2At: true, source: true,
      campaign: { select: { name: true, campaignNo: true, waProgrammeId: true, waTemplateId: true } },
    },
  });
  const feed: FeedLine[] = [];
  // counted apart from the 30 latest above: a daily plan alone can have more than that
  const waiting = await prisma.waCampaignApproval.count({ where: { tenantId, createdById: uid, status: "pending" } });
  let approved7 = 0, rejected7 = 0;
  for (const a of appr) {
    const name = a.campaign.campaignNo ? `${a.campaign.campaignNo} · ${a.campaign.name}` : a.campaign.name;
    const at = a.status === "pending" ? a.createdAt : a.l2At ?? a.l1At ?? a.createdAt;
    if (a.status === "pending") {
      feed.push({ at: at.toISOString(), bot: "outreach", icon: "⏳", text: `Your campaign ${name} (${a.spocCount} contacts) is waiting for approval`, status: "wait" });
    } else if (a.status === "approved") {
      if (at >= week) approved7++;
      feed.push({ at: at.toISOString(), bot: "outreach", icon: "✅", text: `Your campaign ${name} was approved`, status: "ok" });
    } else if (a.status === "rejected") {
      if (at >= week) rejected7++;
      feed.push({ at: at.toISOString(), bot: "outreach", icon: "↩️", text: `Your campaign ${name} was rejected`, status: "bad" });
    }
  }
  // my latest messages: replied / read / delivered / failed / sent (CASPA: the last 40 of the week)
  for (const l of [...inWeek].sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 40)) {
    const about = l.about ? ` (${l.about})` : "";
    if (l.failed) feed.push({ at: l.at.toISOString(), bot: "watcher", icon: "⚠️", text: `Your message to ${l.who} failed${l.reason !== "unknown" ? ` — ${l.reason}` : ""}`, status: "bad" });
    else if (l.repliedAt) feed.push({ at: l.repliedAt.toISOString(), bot: "replies", icon: "💬", text: `${l.who} replied to your message${about}`, status: "ok" });
    else if (l.readAt) feed.push({ at: l.readAt.toISOString(), bot: "outreach", icon: "👀", text: `${l.who} read your message${about}`, status: "ok" });
    else if (l.deliveredAt) feed.push({ at: l.deliveredAt.toISOString(), bot: "outreach", icon: "📬", text: `Your message was delivered to ${l.who}${about}`, status: "ok" });
    else feed.push({ at: l.at.toISOString(), bot: "outreach", icon: "📤", text: `Your message to ${l.who} was sent${about}`, status: "wait" });
  }

  // template robots: the provider copies of the templates of MY campaigns (last 30 days) and sends
  const camps = await prisma.campaign.findMany({
    where: { tenantId, channel: "WHATSAPP", createdById: uid, createdAt: { gte: month } },
    select: { name: true, status: true, waProgrammeId: true, waTemplateId: true },
  });
  const tplIds = [...new Set(camps.map((c) => c.waTemplateId).filter((x): x is string => !!x))];
  const progIds = [...new Set(camps.map((c) => c.waProgrammeId).filter((x): x is string => !!x))];
  const needTpl = camps.filter((c) => !c.waProgrammeId && !c.waTemplateId && c.status !== "CANCELLED").map((c) => c.name);
  const copies = tplIds.length || progIds.length
    ? await prisma.waTemplateCopy.findMany({
        where: { OR: [{ templateId: { in: tplIds } }, { template: { programmeId: { in: progIds } } }] },
        select: { provider: true, templateName: true, status: true, approvedAt: true, updatedAt: true },
        orderBy: { updatedAt: "desc" },
        take: 200,
      })
    : [];
  const cc: Record<Prov, { a: number; w: number; r: number }> = {
    emovur: { a: 0, w: 0, r: 0 }, payperwa: { a: 0, w: 0, r: 0 }, smartping: { a: 0, w: 0, r: 0 },
  };
  for (const c of copies) {
    const pv = c.provider.toLowerCase() as Prov;
    if (!(pv in cc)) continue;
    const st = c.status.toLowerCase();
    if (st === "approved") {
      cc[pv].a++;
      if (c.approvedAt && c.approvedAt >= week)
        feed.push({ at: c.approvedAt.toISOString(), bot: pv, icon: "🎉", text: `${PROVIDERS[pv]} approved your template ${c.templateName}`, status: "ok" });
    } else if (st === "rejected") {
      cc[pv].r++;
      if (c.updatedAt >= week)
        feed.push({ at: c.updatedAt.toISOString(), bot: pv, icon: "❌", text: `${PROVIDERS[pv]} rejected your template ${c.templateName}`, status: "bad" });
    } else if (!["retired", "used_up", "held"].includes(st)) cc[pv].w++;
  }

  const retries7 = inWeek.filter((l) => l.step === "retry").length;
  const followups7 = inWeek.filter((l) => l.step === "followup").length;
  const off = "Not connected to sift yet: this robot works in the WhatsApp bots' own system.";
  const bots: Record<string, Bot> = {
    creator: {
      state: needTpl.length ? "waiting" : "idle",
      metric: needTpl.length ? `${needTpl.length} of your campaign(s) waiting for a template` : "None of your campaigns is waiting for a template",
      last: needTpl.length ? `Writing for: ${needTpl.slice(0, 3).join(", ")}` : "",
      say: needTpl.length
        ? `I'll write the template for ${needTpl.length} of your campaign(s): ${needTpl.slice(0, 3).join(", ")}.`
        : "All your campaigns have their template. Nothing to write for you right now.",
    },
    critic: { state: "off", metric: "Quality scores are not in sift yet", last: "", say: off },
    courier: { state: "off", metric: "Vendor packs are not in sift yet", last: "", say: off },
    ...Object.fromEntries(
      (Object.keys(PROVIDERS) as Prov[]).map((pv) => {
        const x = cc[pv];
        return [pv, {
          state: x.w ? "waiting" : "idle",
          metric: `${x.a} of your templates approved · ${x.w} waiting${x.r ? ` · ${x.r} rejected` : ""}`,
          last: pv === "emovur" ? "Templates reach Emovur by API" : "Templates reach it through its portal",
          say: `${x.a} of your templates approved here, ${x.w} waiting${x.r ? `, ${x.r} rejected` : ""}.`,
        } satisfies Bot];
      }),
    ),
    runner: { state: "off", metric: "Portal work is not in sift yet", last: "", say: off },
    outreach: {
      state: waiting ? "waiting" : "idle",
      metric: `Today: ${tToday.sent} sent · ${tToday.delivered} delivered · ${tToday.read} read`,
      last: waiting ? `${waiting} of your campaign(s) waiting for approval` : "None of your campaigns are waiting for approval",
      say: `Today I sent ${tToday.sent} of your messages: ${tToday.delivered} delivered, ${tToday.read} read.${waiting ? ` ${waiting} of your campaign(s) are waiting for approval.` : ""}`,
    },
    replies: {
      state: toAnswer ? "waiting" : "idle",
      metric: `Today: ${tToday.replied} of your contacts replied`,
      last: `Last 7 days: ${t7.replied} replies to your messages`,
      // CASPA: "— n reply(s) are waiting for your answer" / "Nothing waiting for your answer."
      say: `${tToday.replied} of your contacts replied today. This week: ${t7.replied}. ${toAnswer ? `${toAnswer} repl${toAnswer === 1 ? "y is" : "ies are"} waiting for your answer.` : "Nothing is waiting for your answer."}`,
    },
    retry: {
      state: "idle",
      metric: `Last 7 days: ${retries7} of your messages retried`,
      last: `${t7.failed} of your messages failed in the last 7 days`,
      say: retries7
        ? `I retried ${retries7} of your messages this week.`
        : t7.failed
          ? `${t7.failed} of your messages failed this week — I retry the ones that are safe to retry.`
          : "None of your messages needed a retry this week.",
    },
    followup: {
      state: "idle",
      metric: `Last 7 days: ${followups7} follow-ups to your contacts`,
      last: "Follow-ups stop by themselves when a contact replies",
      say: followups7
        ? `I sent ${followups7} follow-ups to your contacts this week. I stop by myself when someone replies.`
        : "No follow-ups to your contacts this week.",
    },
    watcher: {
      state: tToday.failed ? "waiting" : "idle",
      metric: `Today: ${tToday.failed} of your messages failed`,
      last: top ? `Most common reason this week: ${top[0]} (${top[1]})` : "No failures on your messages this week",
      say: tToday.failed
        ? `Today ${tToday.failed} of your messages failed.${top ? ` Most common reason: ${top[0]}.` : ""}`
        : "None of your messages failed today. All quiet.",
    },
    radar: {
      state: "idle",
      metric: tY.sent
        ? `Yesterday you sent ${tY.sent} · ${tY.delivered} delivered (${Math.round((100 * tY.delivered) / tY.sent)}%) · ${tY.replied} replied`
        : "You sent no messages yesterday",
      last: `Last 7 days: ${t7.sent} sent · ${t7.delivered} delivered · ${t7.replied} replied`,
      say: tY.sent
        ? `Yesterday you sent ${tY.sent} messages: ${tY.delivered} delivered, ${tY.replied} replied.`
        : `You sent no messages yesterday. This week: ${t7.sent} sent, ${t7.replied} replied.`,
    },
  };

  feed.sort((a, b) => b.at.localeCompare(a.at));
  res.json({
    success: true,
    data: {
      counters: {
        sentToday: tToday.sent, deliveredToday: tToday.delivered, readToday: tToday.read,
        repliedToday: tToday.replied, failedToday: tToday.failed, repliesToAnswer: toAnswer, campWaiting: waiting,
      },
      week: { ...t7, retries: retries7, followups: followups7, campApproved: approved7, campRejected: rejected7 },
      bots,
      feed: feed.slice(0, 14 * 8), // the client shows 14 per robot
    },
  });
};
