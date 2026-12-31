// File: svc.routes.ts
// Path: src/routes/svc.routes.ts
//
// External services only (X-Service-Key). See docs/PIPELINE_INTEGRATION.md.

import { Router } from "express";
import { authenticateService, requireServiceScope, runTenantOfStepRun } from "@/middleware/serviceAuth";
import { svcAudience, svcDue, svcDispatched, svcWebhook } from "@/controller/svcCampaign.controller";
import { svcQueuedReplies, svcReplyResult, svcResultBody } from "@/controller/replies.controller";
import { runReminders } from "@/services/reminder.service";
import { sendLock } from "@/services/sendLock.service";
import { validate, idParams } from "@/validators/validator";
import { svcEventBody, svcResultsBody } from "@/validators/svc.validators";
import { getRunInput, postRunEvent, postRunResults } from "@/controller/svc.controller";

const router = Router();
const write = requireServiceScope("step-runs:write");

router.use(authenticateService);

router.get("/health", (req, res) => {
  res.json({ success: true, data: { service: req.service!.code, time: new Date().toISOString(), testOnly: !!sendLock() } });
});
router.use("/step-runs/:id", runTenantOfStepRun);
router.get("/step-runs/:id", requireServiceScope("clients:read"), validate.params(idParams), getRunInput);
router.post(
  "/step-runs/:id/events",
  write,
  validate.request({ params: idParams, body: svcEventBody }),
  postRunEvent,
);
router.post(
  "/step-runs/:id/results",
  write,
  validate.request({ params: idParams, body: svcResultsBody }),
  postRunResults,
);

// ── campaigns: n8n pulls the audience and confirms the dispatch; the provider reports by webhook
router.get("/campaigns/due", requireServiceScope("campaigns:read"), svcDue);
router.get("/campaigns/:id/audience", requireServiceScope("campaigns:read"), svcAudience);
router.post("/campaigns/:id/dispatched", requireServiceScope("campaigns:write"), svcDispatched);
// the email / WhatsApp provider's events — :channel is "email" | "whatsapp" (for logging/routing)
router.post("/webhooks/:channel", requireServiceScope("campaigns:write"), svcWebhook);

// ── answers to replies (the 💬 inbox): n8n takes the queued ones, sends, reports the result
router.get("/replies/queued", requireServiceScope("campaigns:read"), svcQueuedReplies);
router.post("/replies/:id/result", requireServiceScope("campaigns:write"), validate.request({ params: idParams, body: svcResultBody }), svcReplyResult);

// ── reminders: Google Cloud Scheduler calls this every few minutes (docs/REMINDERS.md)
router.post("/reminders/run", requireServiceScope("reminders:run"), async (_req, res) => {
  res.json({ success: true, data: await runReminders() });
});

export default router;
