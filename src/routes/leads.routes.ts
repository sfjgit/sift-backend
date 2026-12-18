// File: leads.routes.ts
// Path: src/routes/leads.routes.ts
import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/validators/validator";
import { getLeads, leadsQuery } from "@/controller/leads.controller";

const router = Router();
router.use(authenticateUser);
router.get("/", authorize("spocs.read"), validate.query(leadsQuery), getLeads);
export default router;
