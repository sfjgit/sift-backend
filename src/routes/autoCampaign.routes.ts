// File: autoCampaign.routes.ts
// Path: src/routes/autoCampaign.routes.ts
//
// F4 ⚡ Auto-Campaign (CASPA ?api=precamp_select / precamp_info / precamp_report + auto create & assign).
// Everyone who can see the e-mail dashboard picks for their own clients; admins pick for every sales person
// and change the settings / auto-pilot.
import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/validators/validator";
import {
  assignAutoHandler, assignBody, configBody, dailyReport, dailyReportDetail, reportDetailQuery, generateAuto, generateBody, generatedTemplates, getConfig, putConfig,
  reportQuery, selectAuto, selectQuery, templatesQuery,
} from "@/controller/autoCampaign.controller";

const router = Router();
router.use(authenticateUser, authorize("spocs.read"));
router.get("/config", getConfig);
router.put("/config", validate.body(configBody), putConfig);
router.get("/select", validate.query(selectQuery), selectAuto);
router.post("/generate", validate.body(generateBody), generateAuto);
router.get("/templates", validate.query(templatesQuery), generatedTemplates);
router.post("/assign", validate.body(assignBody), assignAutoHandler);
router.get("/report", validate.query(reportQuery), dailyReport);
router.get("/report/detail", validate.query(reportDetailQuery), dailyReportDetail);
export default router;
