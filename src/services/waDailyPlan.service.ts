// File: waDailyPlan.service.ts
// Path: src/services/waDailyPlan.service.ts
//
// 🔁 CASPA "Repeat daily" (WA Create Campaign, 23 Dec 2026): a daily plan holds its contacts in order; for every day
// between From and To the next `perDay` contacts of EACH list (business unit + service line) become one WhatsApp
// campaign, made 2 days ahead, that goes through the normal 2-level approval. Nothing is sent from here.
//
// No timer: the server sleeps when nobody uses it. wakePlans() runs when n8n polls /svc/campaigns/due and when anybody's
// approvals count is refreshed (every screen asks every 2 minutes). A day missed because nobody was there is made as
// soon as somebody is, as long as it is still at least tomorrow; a day that is gone is skipped, its contacts keep waiting.
// `lastFor` is claimed in the same transaction that makes the batch, so two servers never make the same day twice.
//
// Every batch is checked again as the plan's owner: still in their list, a valid (personal) mobile, not messaged since.

import type { NextFunction, Request, Response } from "express";
import prisma from "@/utils/prisma/client";
import { runAsPlatform, runInTenant } from "@/utils/prisma/tenant";
import { runWithChanges } from "@/utils/prisma/changes";
import { AUTH_USER_SELECT } from "@/middleware/auth";
import { makeWaCampaign } from "@/controller/waCampaign.controller";
import { EMPTY_LIST_QUERY, spocListWhere, type Asker } from "@/controller/spoc.controller";
import { mobile10, offeredWaMessages } from "@/controller/whatsapp.controller";
import { getUserPermissionMap } from "@/services/permission.service";
import { NOT_PERSONAL_TEXT, personalOk } from "@/services/waPersonal.service";
import { readWaRules, waOff } from "@/services/waRules.service";

export const PLAN_AHEAD_DAYS = 2;
const DAY_MS = 86_400_000;
const CHUNK = 5000; // ids per query

/** a calendar day in India, n days from today, as the DATE columns hold it */
export const istDay = (plus = 0) => new Date(`${new Date(Date.now() + 330 * 60_000 + plus * DAY_MS).toISOString().slice(0, 10)}T00:00:00Z`);
export const dayStr = (d: Date) => d.toISOString().slice(0, 10);
/** "B2B|KAAS" → "B2B KAAS" */
export const listName = (line: string) => line.split("|").filter(Boolean).join(" ") || "No list";

export type PlanContact = { id: string; clientId: string; mobile: string; line: string };

/** which of these SPOCs the plan's owner may message, and why not the others (order kept, one per mobile) */
export async function checkPlanContacts(who: Asker, ids: string[], programmeId: string, skipGot: boolean) {
  const tenantId = who.user.tenantId;
  const scope = await spocListWhere(who, EMPTY_LIST_QUERY);
  const byId = new Map<string, PlanContact & { personal: boolean }>();
  const got = new Set<string>();
  const parts: string[][] = [];
  for (let i = 0; i < ids.length; i += CHUNK) parts.push(ids.slice(i, i + CHUNK));
  const load = async (part: string[]) => {
    const spocs = await prisma.clientSpoc.findMany({
      where: { AND: [scope, { id: { in: part } }] },
      select: { id: true, phone: true, clientId: true, businessUnit: { select: { code: true, name: true } }, serviceLine: { select: { code: true, name: true } } },
    });
    const personal = await personalOk(tenantId, spocs);
    for (const s of spocs)
      byId.set(s.id, {
        id: s.id, clientId: s.clientId, mobile: mobile10(s.phone), personal: personal.get(s.id) ?? true,
        line: `${s.businessUnit?.code ?? s.businessUnit?.name ?? ""}|${s.serviceLine?.code ?? s.serviceLine?.name ?? ""}`,
      });
    if (!skipGot) return;
    // CASPA's "already messaged": this message went, or is waiting to go, to the SPOC or to the same mobile
    const mobiles = spocs.map((s) => mobile10(s.phone)).filter(Boolean);
    const rows = await prisma.campaignRecipient.findMany({
      where: {
        campaign: { channel: "WHATSAPP", waProgrammeId: programmeId },
        status: { notIn: ["FAILED", "BOUNCED"] },
        OR: [{ spocId: { in: part } }, { phone: { in: mobiles } }],
      },
      select: { spocId: true, phone: true },
    });
    for (const r of rows) got.add(r.spocId).add(mobile10(r.phone));
  };
  for (let i = 0; i < parts.length; i += 3) await Promise.all(parts.slice(i, i + 3).map(load));

  const ok: PlanContact[] = [];
  const out: { id: string; text: string }[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const s = byId.get(id);
    const no = (text: string) => out.push({ id, text });
    if (!s) no("Not in your list any more");
    else if (!s.mobile) no("No valid 10-digit mobile");
    else if (!s.personal) no(NOT_PERSONAL_TEXT);
    else if (seen.has(s.mobile)) no("Same mobile as another contact");
    else if (skipGot && (got.has(id) || got.has(s.mobile))) no("Already got this message");
    else {
      seen.add(s.mobile);
      ok.push({ id, clientId: s.clientId, mobile: s.mobile, line: s.line });
    }
  }
  return { ok, out };
}

type Plan = NonNullable<Awaited<ReturnType<typeof loadPlan>>>;
const loadPlan = (id: string) => prisma.waDailyPlan.findUnique({ where: { id } });

const waiting = { campaignId: null, leftOut: null };

/** one day of a plan: one campaign per list, or nothing when another server already made it. Returns the campaigns made. */
async function makeDay(plan: Plan, who: Asker, msg: { id: string; name: string; template: { id: string; body: string } }, day: Date) {
  const lines = await prisma.waDailyPlanContact.groupBy({ by: ["line"], where: { planId: plan.id, ...waiting }, orderBy: { line: "asc" } });
  const batches: { line: string; ok: PlanContact[] }[] = [];
  const left = new Map<string, string[]>(); // reason → SPOC ids
  const mobiles = new Set<string>(); // one message per mobile a day, over all lists
  for (const { line } of lines) {
    const ok: PlanContact[] = [];
    // top the batch up with the next contacts when some are left out
    for (let after = -1; ok.length < plan.perDay; ) {
      const next = await prisma.waDailyPlanContact.findMany({
        where: { planId: plan.id, line, ...waiting, pos: { gt: after } },
        orderBy: { pos: "asc" },
        take: plan.perDay - ok.length,
        select: { spocId: true, pos: true },
      });
      if (!next.length) break;
      after = next[next.length - 1]!.pos;
      const c = await checkPlanContacts(who, next.map((n) => n.spocId), plan.programmeId, plan.skipGot);
      for (const o of c.out) left.set(o.text, [...(left.get(o.text) ?? []), o.id]);
      for (const o of c.ok) {
        if (mobiles.has(o.mobile)) left.set("Same mobile as another contact", [...(left.get("Same mobile as another contact") ?? []), o.id]);
        else mobiles.add(o.mobile), ok.push(o);
      }
    }
    if (ok.length) batches.push({ line, ok });
  }
  return prisma.$transaction(
    async (tx) => {
      const mine = await tx.waDailyPlan.updateMany({ where: { id: plan.id, status: "active", lastFor: plan.lastFor }, data: { lastFor: day, note: null } });
      if (!mine.count) return null; // made by somebody else, or paused in the meantime
      for (const [text, ids] of left)
        await tx.waDailyPlanContact.updateMany({ where: { planId: plan.id, spocId: { in: ids } }, data: { leftOut: text, day } });
      for (const b of batches) {
        const c = await makeWaCampaign(tx, {
          tenantId: plan.tenantId, creatorId: plan.createdById, msg, ok: b.ok, day: dayStr(day), time: plan.time,
          plan: { id: plan.id, list: listName(b.line) },
        });
        await tx.waDailyPlanContact.updateMany({ where: { planId: plan.id, spocId: { in: b.ok.map((o) => o.id) } }, data: { campaignId: c.id, day } });
      }
      return batches.length;
    },
    { timeout: 120_000, maxWait: 20_000 },
  );
}

const stop = (id: string, status: "paused" | "done", note: string) =>
  prisma.waDailyPlan.updateMany({ where: { id, status: "active" }, data: { status, note } });

/** make every batch of one plan that is due (up to 2 days ahead). Runs as the plan's owner, in their company. */
export async function runPlan(id: string): Promise<number> {
  let plan = await loadPlan(id);
  if (!plan || plan.status !== "active") return 0;
  const user = await prisma.user.findUnique({ where: { id: plan.createdById }, select: AUTH_USER_SELECT });
  const grant = user?.isActive ? (await getUserPermissionMap(user))["spocs.update"] : undefined;
  if (!user || !grant) return void (await stop(id, "paused", "The person who made this plan can no longer create campaigns.")), 0;
  const { rules } = await readWaRules(plan.tenantId);
  if (waOff(rules, user.id, "create")) return void (await stop(id, "paused", "WA Create Campaign is switched off by the WhatsApp admin.")), 0;
  const msg = (await offeredWaMessages(plan.tenantId)).find((m) => m.id === plan!.programmeId);
  if (!msg) return void (await stop(id, "paused", "The message is not available any more.")), 0;
  const who: Asker = { user, scope: grant === true ? null : grant };

  const horizon = istDay(PLAN_AHEAD_DAYS);
  let made = 0;
  let day = new Date(Math.max(plan.fromDate.getTime(), istDay(1).getTime(), plan.lastFor ? plan.lastFor.getTime() + DAY_MS : 0));
  for (; day <= horizon && (!plan.toDate || day <= plan.toDate); day = new Date(day.getTime() + DAY_MS)) {
    const n = await makeDay(plan, who, { id: msg.id, name: msg.name, template: msg.template! }, day);
    if (n === null) return made;
    made += n;
    plan = { ...plan, lastFor: day };
  }
  const rest = await prisma.waDailyPlanContact.count({ where: { planId: id, ...waiting } });
  if (!rest && plan.stopWhenDone) await stop(id, "done", "Every contact has been planned.");
  else if (plan.toDate && plan.toDate <= horizon) await stop(id, "done", rest ? `The To date is reached; ${rest} contact(s) were not planned.` : "The To date is reached.");
  else if (!rest) await prisma.waDailyPlan.updateMany({ where: { id, status: "active", note: null }, data: { note: "Every contact has been planned." } });
  return made;
}

/** a plan's batches must not be lost because one of them failed: the reason stays on the plan and it is tried again */
export async function runPlanSafe(id: string) {
  try {
    return await runPlan(id);
  } catch (e) {
    console.error(`waDailyPlan ${id}:`, e);
    await prisma.waDailyPlan
      .updateMany({ where: { id, status: "active" }, data: { note: "The last batch could not be made; it is tried again by itself." } })
      .catch(() => undefined);
    return 0;
  }
}

let running: Promise<void> | null = null;
let lookedAt = 0;
const LOOK_EVERY_MS = 5 * 60_000;

/** every plan of every company that has a batch to make; at most every 5 minutes per server */
export function wakePlans(): Promise<void> {
  if (running) return running;
  if (Date.now() - lookedAt < LOOK_EVERY_MS) return Promise.resolve();
  lookedAt = Date.now();
  running = (async () => {
    const horizon = istDay(PLAN_AHEAD_DAYS);
    const due = await runAsPlatform(() =>
      prisma.waDailyPlan.findMany({
        where: { status: "active", fromDate: { lte: horizon }, OR: [{ lastFor: null }, { lastFor: { lt: horizon } }] },
        select: { id: true, tenantId: true, createdById: true },
      }),
    );
    for (const p of due) await runInTenant(p.tenantId, () => runWithChanges({ actorId: p.createdById, source: "daily-plan" }, () => runPlanSafe(p.id)));
  })()
    .catch((e) => console.error("wakePlans:", e))
    .finally(() => (running = null));
  return running;
}

/** route step: look for due batches first (waited for: the server may sleep right after the answer); never fails the request */
export const wakePlansFirst = async (_req: Request, _res: Response, next: NextFunction) => {
  await wakePlans();
  next();
};
