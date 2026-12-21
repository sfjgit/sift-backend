// File: waRules.controller.ts
// Path: src/controller/waRules.controller.ts
//
// G12 — the WhatsApp rules (see services/waRules.service.ts).
//   GET /wa-campaigns/rules/mine   what is off for ME (every screen hides those parts), my send limits
//   GET /wa-campaigns/rules        the rules + the people and messages to pick from (outreach.manage or super admin)
//   PUT /wa-campaigns/rules        save them (outreach.manage or super admin), audit-logged

import type { Request, Response } from "express";
import prisma from "@/utils/prisma/client";
import { createAuditLog } from "@/services/auditLogs.service";
import { WA_PARTS, readWaRules, waOff, type WaRules } from "@/services/waRules.service";

export const waRulesMine = async (req: Request, res: Response) => {
  const { rules } = await readWaRules(req.user.tenantId);
  const uid = req.user.id;
  const full = rules.full.includes(uid);
  res.json({
    success: true,
    data: {
      none: !full && rules.none.includes(uid),
      off: WA_PARTS.filter((p) => !!waOff(rules, uid, p)),
      hideMsgs: full ? [] : rules.hideMsgs,
      send: full
        ? null
        : { maxClick: rules.maxClick, sunday: rules.sunday, sendFrom: rules.sendFrom, sendTo: rules.sendTo },
    },
  });
};

export const waRulesGet = async (req: Request, res: Response) => {
  const tenantId = req.user.tenantId;
  const [{ rules }, users, msgs] = await Promise.all([
    readWaRules(tenantId),
    prisma.user.findMany({
      where: { tenantId, isActive: true },
      orderBy: { firstName: "asc" },
      select: { id: true, firstName: true, lastName: true },
    }),
    prisma.waProgramme.findMany({
      where: { tenantId, status: "approved" },
      orderBy: { name: "asc" },
      select: { id: true, name: true, serviceLine: true },
    }),
  ]);
  res.json({
    success: true,
    data: {
      rules,
      parts: WA_PARTS,
      users: users.map((u) => ({ id: u.id, name: [u.firstName, u.lastName].filter(Boolean).join(" ") })),
      messages: msgs,
    },
  });
};

export const waRulesSave = async (req: Request, res: Response) => {
  const next = req.validatedBody as WaRules;
  if (next.sendFrom > next.sendTo) {
    res.status(400).json({ success: false, code: "BAD_HOURS", message: "“From” must be before “to”." });
    return;
  }
  const { rules: before, settings } = await readWaRules(req.user.tenantId);
  await prisma.tenant.update({
    where: { id: req.user.tenantId },
    data: { settings: { ...settings, waRules: next } as object },
  });
  await createAuditLog({
    actorId: req.user.id,
    action: "UPDATE",
    module: "whatsapp_rules",
    recordId: req.user.tenantId,
    oldData: before,
    newData: next,
    req,
  });
  res.json({ success: true, data: { rules: next } });
};
