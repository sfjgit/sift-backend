// File: callPriority.routes.ts
// Path: src/routes/callPriority.routes.ts
import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/validators/validator";
import { callPriorityQuery, countCallPriority, getCallPriority } from "@/controller/callPriority.controller";

const router = Router();
router.use(authenticateUser);
router.get("/", authorize("spocs.read"), validate.query(callPriorityQuery), getCallPriority);
router.get("/count", authorize("spocs.read"), validate.query(callPriorityQuery), countCallPriority);
export default router;
