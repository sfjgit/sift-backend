// File: ai.routes.ts
// Path: src/routes/ai.routes.ts
//
// AI assistant layer (docs: CRM_AI_Assistant_Layer_Spec_v1). Guards run in the
// spec's order: auth → G1 mode/permission → G2 input + rate → G2.5 quota → resolver.
// Nothing here writes business data. Actions (services/ai/action.service) are only
// PROPOSED here; the person confirms and their own browser calls the normal
// endpoints with their own permissions.

import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize, requireSuperAdmin } from "@/middleware/authorize";
import { idParams, validate } from "@/validators/validator";
import { aiAccess, aiInputLimit, aiQuota, aiRateLimit } from "@/middleware/aiAccess";
import { getAiMe, getInsights, logLocalCommand, runCommand, setAiPreference } from "@/controller/aiCommand.controller";
import { deleteTemplate, exportCanvas, generate, listTemplates, run, saveTemplate } from "@/controller/aiCanvas.controller";
import {
  addPricing,
  deleteOverride,
  getSettings,
  listCommandTemplates,
  patchCommandTemplate,
  updateSettings,
  upsertOverride,
  upsertQuotas,
} from "@/controller/aiSettings.controller";
import { exportUsage, getUsage } from "@/controller/aiUsage.controller";
import * as threads from "@/controller/aiThread.controller";
import { askGuideCtrl, guideAskBody, guideMe } from "@/controller/aiGuide.controller";

const router = Router();
router.use(authenticateUser);

// me
router.get("/me", getAiMe);
router.put("/me/preference", setAiPreference);

// COMMAND
router.get("/insights", aiAccess("COMMAND"), aiRateLimit("COMMAND"), getInsights);
router.post("/command/local", aiAccess("COMMAND"), aiRateLimit("COMMAND"), logLocalCommand);
router.post("/command", aiAccess("COMMAND"), aiInputLimit("input"), aiRateLimit("COMMAND"), aiQuota("COMMAND"), runCommand);

// CANVAS
router.post("/canvas/generate", aiAccess("CANVAS"), aiInputLimit("prompt"), aiRateLimit("CANVAS"), aiQuota("CANVAS"), generate);
router.post("/canvas/run", aiAccess("CANVAS"), aiRateLimit("CANVAS"), run);
router.get("/canvas/templates", aiAccess("CANVAS"), listTemplates);
router.post("/canvas/templates", aiAccess("CANVAS", "ai_assistant.canvas_save_template"), saveTemplate);
router.delete("/canvas/templates/:id", aiAccess("CANVAS"), validate.params(idParams), deleteTemplate);
// exports are for the super admin only
router.post("/canvas/export", requireSuperAdmin, aiAccess("CANVAS", "ai_assistant.canvas_export"), aiQuota("EXPORT"), exportCanvas);

// THREADS — saved conversations (follow-ups, explain, memory). Same guards as canvas.
// the one box: open to whoever has either mode on, charged to the one they have
router.post("/assist", aiAccess("EITHER"), aiInputLimit("prompt"), aiRateLimit("ACTIVE"), aiQuota("ACTIVE"), threads.assistAsk);
router.post("/threads/ask", aiAccess("CANVAS"), aiInputLimit("prompt"), aiRateLimit("CANVAS"), aiQuota("CANVAS"), threads.ask);
router.get("/threads", aiAccess("CANVAS"), threads.list);
router.get("/suggestions", aiAccess("CANVAS"), threads.suggestions);
router.post("/threads", aiAccess("CANVAS"), aiRateLimit("CANVAS"), threads.createFromSpec);
router.get("/threads/:id", aiAccess("CANVAS"), validate.params(idParams), threads.open);
router.patch("/threads/:id", aiAccess("CANVAS"), validate.params(idParams), threads.patch);
router.put("/threads/:id/spec", aiAccess("CANVAS"), aiRateLimit("CANVAS"), validate.params(idParams), threads.editSpec);
router.delete("/threads/:id", aiAccess("CANVAS"), validate.params(idParams), threads.remove);

// GUIDE — "Ask Disha", the in-app guide: every signed-in user; own day / week / month limits
router.get("/guide/me", guideMe);
router.post("/guide/ask", aiRateLimit("GUIDE"), validate.body(guideAskBody), aiQuota("GUIDE"), askGuideCtrl);

// settings (never reachable through the AI itself)
const manage = authorize("ai_assistant.settings_manage");
router.get("/settings", manage, getSettings);
router.put("/settings", manage, updateSettings);
router.put("/settings/quotas", manage, upsertQuotas);
router.post("/settings/overrides", manage, upsertOverride);
router.delete("/settings/overrides/:id", manage, validate.params(idParams), deleteOverride);
router.post("/settings/pricing", manage, addPricing);
router.get("/settings/templates", manage, listCommandTemplates);
router.patch("/settings/templates/:id", manage, validate.params(idParams), patchCommandTemplate);

// usage & cost
const usage = authorize("ai_assistant.usage_view");
router.get("/usage", usage, getUsage);
router.get("/usage/export", usage, requireSuperAdmin, exportUsage);

export default router;
