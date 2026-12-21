// File: waCampaign.routes.ts — CASPA WhatsApp Pre-Campaigns (?api=wa_camp_approval): schedule + 2-level approval
import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { idParams, validate } from "@/validators/validator";
import {
  approveWaCampaign, createWaCampaign, rejectWaCampaign, waApprCount, waApprDecideBody, waApprList, waApprListQuery,
  waCampCreateBody, waCampInfo, waCampUsage, waemReport,
} from "@/controller/waCampaign.controller";
import { waBotroom } from "@/controller/waBotroom.controller";

const router = Router();
router.use(authenticateUser);
router.get("/info", authorize("spocs.read"), waCampInfo);
router.get("/usage", authorize("spocs.read"), waCampUsage);
router.get("/count", authorize("spocs.read"), waApprCount);
router.get("/waem", authorize("spocs.read"), waemReport); // G9 📧 Email → WhatsApp Report
router.get("/botroom", authorize("spocs.read"), waBotroom); // G10 🤖 Bot Room (personal, read-only)
router.get("/", authorize("spocs.read"), validate.query(waApprListQuery), waApprList);
router.post("/", authorize("spocs.update"), validate.body(waCampCreateBody), createWaCampaign);
// the approver check is inside: only the pending level's approver may decide
router.post("/:id/approve", authorize("spocs.read"), validate.params(idParams), validate.body(waApprDecideBody), approveWaCampaign);
router.post("/:id/reject", authorize("spocs.read"), validate.params(idParams), validate.body(waApprDecideBody), rejectWaCampaign);
export default router;
