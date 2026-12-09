// File: aiGuide.controller.ts
// Path: src/controller/aiGuide.controller.ts
//
// Disha, the in-app guide (25 Nov 2026). Every signed-in user may ask; questions are counted under the
// GUIDE usage mode (day / week / month limits, AI settings) and the org's monthly AI budget.

import type { Request, Response } from "express";
import { z } from "zod";
import { askGuide, guideQuota } from "@/services/ai/guide.service";
import { aiKillSwitchOn, llmConfigured } from "@/services/ai/settings.service";
import { budgetState } from "@/services/ai/cost.service";

export const guideAskBody = z.object({
  question: z.string().trim().min(2, "Ask a question").max(500, "Keep it under 500 characters"),
  /** the page the user is on (/clients …) */
  page: z.string().trim().max(200).default("/"),
});

// POST /ai/guide/ask — { say, steps, dont, links, source: ai | faq, note? }
export const askGuideCtrl = async (req: Request, res: Response) => {
  const body = req.validatedBody as z.infer<typeof guideAskBody>;
  const data = await askGuide(req.user, body);
  res.json({ success: true, data: { ...data, quota: await guideQuota(req.user) } });
};

// GET /ai/guide/me — questions used / allowed (the tightest of day / week / month) and whether the AI part is on
export const guideMe = async (req: Request, res: Response) => {
  const [quota, budget] = await Promise.all([guideQuota(req.user), budgetState()]);
  res.json({
    success: true,
    data: { quota, aiReady: llmConfigured() && !aiKillSwitchOn() && !budget.exhausted, basicMode: budget.exhausted },
  });
};
