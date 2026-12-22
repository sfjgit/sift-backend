// File: campaignApproval.routes.ts
// Path: src/routes/campaignApproval.routes.ts
//
// CASPA ✅ Campaign Approvals (?api=camp_approval): submit, list, count, urgent, approve, reject, restore, and who
// approves whom. Every signed-in user may open it (CASPA since 17 Dec); what each one may do is decided per level.
import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { idParams, validate } from "@/validators/validator";
import {
  approvalCount, approvalDecideBody, approvalOfCampaign, approvalListQuery, approvalRulesBody, approvalSubmitBody, approvalUrgent,
  approveApproval, getApprovalRules, listApprovals, putApprovalRules, rejectApproval, restoreApproval, submitApproval, emergencyApproval, emergencyBody, reslotApproval, reslotBody,
} from "@/controller/campaignApproval.controller";

const router = Router();
router.use(authenticateUser);
router.get("/", authorize("spocs.read"), validate.query(approvalListQuery), listApprovals);
router.get("/count", authorize("spocs.read"), approvalCount);
router.get("/urgent", authorize("spocs.read"), approvalUrgent);
router.get("/by-campaign/:id", authorize("spocs.read"), validate.params(idParams), approvalOfCampaign);
router.get("/rules", authorize("spocs.read"), getApprovalRules);
router.put("/rules", authorize("spocs.read"), validate.body(approvalRulesBody), putApprovalRules);
router.post("/submit", authorize("spocs.read"), validate.body(approvalSubmitBody), submitApproval);
router.post("/:id/approve", authorize("spocs.read"), validate.request({ params: idParams, body: approvalDecideBody }), approveApproval);
router.post("/:id/reject", authorize("spocs.read"), validate.request({ params: idParams, body: approvalDecideBody }), rejectApproval);
// BG19 — a super admin approves everything still waiting, with a comment naming who did not act
router.post("/:id/emergency", authorize("spocs.read"), validate.request({ params: idParams, body: emergencyBody }), emergencyApproval);
// BG20 — approved after its send time: a new weekday time for the mail still waiting
router.post("/:id/reslot", authorize("spocs.read"), validate.request({ params: idParams, body: reslotBody }), reslotApproval);
router.post("/:id/restore", authorize("spocs.read"), validate.request({ params: idParams, body: approvalDecideBody }), restoreApproval);
export default router;
