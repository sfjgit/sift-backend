// File: waRules.service.ts
// Path: src/services/waRules.service.ts
//
// G12 — CASPA's WhatsApp rules per dashboard (whatsapp_health_dashboard.php > Settings > Dashboards, read by
// combined_spoc_dashboard.php combined_wa_dash_off / combined_wa_dash_send_off, 16–17 Dec 2026). sift has ONE working
// screen (the workspace), so ONE rule set per company, kept on the tenant (Tenant.settings.waRules — no extra table):
//   off        WhatsApp parts switched off for everyone (CASPA actions_off / apis_off)
//   full       users the rules never apply to (CASPA full)            none   users with no WhatsApp at all (CASPA none)
//   send limits — only for ▶ Send Now (CASPA ?wa_ajax=send): most contacts in one click (maxClick, default 5000),
//              messages not offered (hideMsgs), Sunday allowed, hours from–to (India time)
// Nothing saved = everything allowed, exactly as before. Checked on the server (waGate / waSendOff); the screens hide
// what is off (GET /wa-campaigns/rules/mine).

import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import prisma from "@/utils/prisma/client";

export const WA_PARTS = ["status", "meet", "create", "send", "templates", "report", "waem", "botroom", "approvals"] as const;
export type WaPart = (typeof WA_PARTS)[number];
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

export const waRulesBody = z
  .object({
    off: z.array(z.enum(WA_PARTS)).max(WA_PARTS.length),
    full: z.array(z.string().uuid()).max(500),
    none: z.array(z.string().uuid()).max(500),
    maxClick: z.number().int().min(0).max(100_000), // 0 = no limit
    hideMsgs: z.array(z.string().uuid()).max(500),
    sunday: z.boolean(),
    sendFrom: z.string().regex(HM),
    sendTo: z.string().regex(HM),
  })
  .strict();
export type WaRules = z.infer<typeof waRulesBody>;
export const WA_RULES_DEFAULT: WaRules = {
  off: [], full: [], none: [], maxClick: 5000, hideMsgs: [], sunday: true, sendFrom: "00:00", sendTo: "23:59",
};

/** the saved rules merged over the defaults; anything unreadable = everything allowed (CASPA: "works as before") */
export async function readWaRules(tenantId: string): Promise<{ rules: WaRules; settings: Record<string, unknown> }> {
  try {
    const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } });
    const settings = (t?.settings ?? {}) as Record<string, unknown>;
    const parsed = waRulesBody.partial().safeParse(settings.waRules ?? {});
    const saved = parsed.success ? Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined)) : {};
    return { rules: { ...WA_RULES_DEFAULT, ...saved } as WaRules, settings };
  } catch {
    return { rules: WA_RULES_DEFAULT, settings: {} };
  }
}

const MSG_NONE = "WhatsApp is switched off for your login. Please ask the WhatsApp admin.";
const MSG_OFF = "This is switched off by the WhatsApp admin.";

/** '' = allowed, else the message to show */
export function waOff(r: WaRules, userId: string, part: WaPart): string {
  if (r.full.includes(userId)) return "";
  if (r.none.includes(userId)) return MSG_NONE;
  return r.off.includes(part) ? MSG_OFF : "";
}

const istNow = () => {
  const d = new Date(Date.now() + 330 * 60_000);
  return { hm: d.toISOString().slice(11, 16), sunday: d.getUTCDay() === 0 };
};

/** the send limits of ▶ Send Now (CASPA combined_wa_dash_send_off); '' = allowed */
export function waSendOff(r: WaRules, userId: string, n: number, programmeId: string | undefined): string {
  if (r.full.includes(userId)) return "";
  if (r.maxClick > 0 && n > r.maxClick)
    return `At most ${r.maxClick.toLocaleString("en-IN")} contacts in one Send (you chose ${n.toLocaleString("en-IN")}). Nothing was sent: please send them in parts.`;
  if (programmeId && r.hideMsgs.includes(programmeId)) return "This message is not offered here. Nothing was sent.";
  const now = istNow();
  if (!r.sunday && now.sunday) return "No WhatsApp sends on Sunday. Nothing was sent.";
  if (now.hm < r.sendFrom || now.hm > r.sendTo)
    return `WhatsApp sends are allowed ${r.sendFrom}–${r.sendTo} (India time). Nothing was sent.`;
  return "";
}

/** route guard: refuses with 403 WA_OFF when the part is switched off for this person */
export const waGate = (part: WaPart | ((req: Request) => WaPart)) => async (req: Request, res: Response, next: NextFunction) => {
  const { rules } = await readWaRules(req.user.tenantId);
  const msg = waOff(rules, req.user.id, typeof part === "function" ? part(req) : part);
  if (msg) {
    res.status(403).json({ success: false, code: "WA_OFF", message: msg });
    return;
  }
  next();
};

/** ▶ Send Now guard: the part switch, then the send limits (body = waSendBody) */
export const waSendGate = async (req: Request, res: Response, next: NextFunction) => {
  const { rules } = await readWaRules(req.user.tenantId);
  const b = (req.validatedBody ?? req.body ?? {}) as { spocIds?: unknown[]; programmeId?: string };
  const msg =
    waOff(rules, req.user.id, "send") ||
    waSendOff(rules, req.user.id, Array.isArray(b.spocIds) ? b.spocIds.length : 0, b.programmeId);
  if (msg) {
    res.status(403).json({ success: false, code: "WA_OFF", message: msg });
    return;
  }
  next();
};
