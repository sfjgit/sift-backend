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
import { createWaPlan, getWaPlan, listWaPlans, setWaPlan, waPlanBody, waPlanQuery, waPlanSetBody } from "@/controller/waDailyPlan.controller";
import { waListQuery } from "@/controller/waStatus.controller";
import { wakePlansFirst } from "@/services/waDailyPlan.service";
import { waRulesGet, waRulesMine, waRulesSave } from "@/controller/waRules.controller";
import { waGate, waRulesBody } from "@/services/waRules.service";

const router = Router();
router.use(authenticateUser);
// G12 WhatsApp rules: GET /rules/mine for everyone; read / save for outreach.manage (super admin passes authorize)
router.get("/rules/mine", authorize("spocs.read"), waRulesMine);
router.get("/rules", authorize("outreach.manage"), waRulesGet);
router.put("/rules", authorize("outreach.manage"), validate.body(waRulesBody), waRulesSave);
const create = waGate("create");
const appr = waGate("approvals");
router.get("/info", authorize("spocs.read"), create, waCampInfo);
router.get("/usage", authorize("spocs.read"), waCampUsage);
router.get("/count", authorize("spocs.read"), appr, wakePlansFirst, waApprCount); // asked by every screen every 2 min: also makes the daily plans' due batches
router.get("/waem", authorize("spocs.read"), waGate("waem"), waemReport); // G9 📧 Email → WhatsApp Report
router.get("/botroom", authorize("spocs.read"), waGate("botroom"), waBotroom); // G10 🤖 Bot Room (personal, read-only)
router.get("/", authorize("spocs.read"), appr, validate.query(waApprListQuery), waApprList);
router.post("/", authorize("spocs.update"), create, validate.body(waCampCreateBody), createWaCampaign);
// 🔁 daily plans (CASPA "Repeat daily"): the query names the list, for "All contacts of the filters"
router.get("/plans", authorize("spocs.read"), create, listWaPlans);
router.post("/plans", authorize("spocs.update"), create, validate.request({ query: waListQuery, body: waPlanBody }), createWaPlan);
router.get("/plans/:id", authorize("spocs.read"), create, validate.request({ params: idParams, query: waPlanQuery }), getWaPlan);
router.patch("/plans/:id", authorize("spocs.update"), create, validate.request({ params: idParams, body: waPlanSetBody }), setWaPlan);
// the approver check is inside: only the pending level's approver may decide
router.post("/:id/approve", authorize("spocs.read"), appr, validate.params(idParams), validate.body(waApprDecideBody), approveWaCampaign);
router.post("/:id/reject", authorize("spocs.read"), appr, validate.params(idParams), validate.body(waApprDecideBody), rejectWaCampaign);
export default router;
