// File: waCampaign.routes.ts — CASPA WhatsApp Pre-Campaigns (?api=wa_camp_approval): schedule + 2-level approval
import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/validators/validator";
import { createWaCampaign, waCampCreateBody, waCampInfo, waCampUsage } from "@/controller/waCampaign.controller";

const router = Router();
router.use(authenticateUser);
router.get("/info", authorize("spocs.read"), waCampInfo);
router.get("/usage", authorize("spocs.read"), waCampUsage);
router.post("/", authorize("spocs.update"), validate.body(waCampCreateBody), createWaCampaign);
export default router;
