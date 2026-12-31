// File: campaign.routes.ts
// Path: src/routes/campaign.routes.ts
//
// Campaigns, people-facing (JWT). n8n and the provider use /svc/campaigns/* instead.

import { campaignHistory, campaignHistoryQuery } from "@/controller/campaignHistory.controller";
import { Router } from "express";
import {
  backupPersonalTemplates, clearPersonalTemplates, deletePersonalTemplates, getPersonalTemplate,
  listPersonalTemplates, personalTemplateIdsBody, personalTemplatePurgeBody, personalTemplateQuery, personalTemplateRegenBody, purgePersonalTemplates, regeneratePersonalTemplate,
} from "@/controller/personalTemplate.controller";
import { campaignContent, freshReview, freshReviewBody, campaignDetail } from "@/controller/campaignDetail.controller";
import { z } from "zod";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/validators/validator";
import {
  audienceCount,
  createTemplate,
  listTemplates,
  templateBody,
  updateTemplate,
  campaignBody,
  campaignListQuery,
  campaignPatchBody,
  createCampaign,
  getCampaign,
  listCampaigns,
  updateCampaign,
} from "@/controller/campaign.controller";
import { postCampaign, postCampaignQuery } from "@/controller/postCampaign.controller";

const router = Router();
router.use(authenticateUser);
const idParams = z.object({ id: z.string().uuid() });

// templates — before /:id so "templates" is not read as a campaign id
router.get("/templates", authorize("outreach.read"), listTemplates);
router.post("/templates", authorize("outreach.manage"), validate.body(templateBody), createTemplate);
router.patch("/templates/:id", authorize("outreach.manage"), validate.request({ params: idParams, body: templateBody }), updateTemplate);

// CASPA Templates tab — saved personalised mails per SPOC (yours; all for admins). Before /:id.
router.get("/saved-templates", authorize("spocs.read"), validate.query(personalTemplateQuery), listPersonalTemplates);
router.get("/saved-templates/backup", authorize("spocs.read"), backupPersonalTemplates);
router.post("/saved-templates/delete", authorize("spocs.read"), validate.body(personalTemplateIdsBody), deletePersonalTemplates);
router.post("/saved-templates/clear", authorize("spocs.read"), clearPersonalTemplates);
router.post("/saved-templates/purge", authorize("spocs.read"), validate.body(personalTemplatePurgeBody), purgePersonalTemplates);
router.get("/saved-templates/:id", authorize("spocs.read"), validate.params(idParams), getPersonalTemplate);
router.post("/saved-templates/:id/regenerate", authorize("spocs.read"), validate.params(idParams), validate.body(personalTemplateRegenBody), regeneratePersonalTemplate);

// CASPA 📜 Campaign History (own campaigns unless outreach.read; counted over your SPOCs)
router.get("/history", authorize("spocs.read"), validate.query(campaignHistoryQuery), campaignHistory);
// H1 📈 Post Campaign: pre / post analysis of the e-mail campaigns in a date range (+ WhatsApp beside it)
router.get("/post-analysis", authorize("spocs.read"), validate.query(postCampaignQuery), postCampaign);
router.get("/", authorize("outreach.read"), validate.query(campaignListQuery), listCampaigns);
router.post("/", authorize("outreach.manage"), validate.body(campaignBody), createCampaign);
// CASPA 📣 Campaign detail — salespeople too, for campaigns that reached their SPOCs
router.get("/:id/detail", authorize("spocs.read"), validate.params(idParams), campaignDetail);
router.get("/:id/content", authorize("spocs.read"), validate.params(idParams), campaignContent);
// BG21 — review one SPOC's own fresh mail before it goes (approve / reject clears it)
router.post("/:id/fresh-review", authorize("spocs.read"), validate.request({ params: idParams, body: freshReviewBody }), freshReview);
router.get("/:id", authorize("outreach.read"), validate.params(idParams), getCampaign);
router.patch("/:id", authorize("outreach.manage"), validate.request({ params: idParams, body: campaignPatchBody }), updateCampaign);
router.get("/:id/audience-count", authorize("outreach.read"), validate.params(idParams), audienceCount);

export default router;
