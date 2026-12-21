// File: personalMail.routes.ts
// Path: src/routes/personalMail.routes.ts
//
// F2 / F3 personalised mails: readiness, models, and my generation queue (see personalMail.controller.ts).
import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/validators/validator";
import {
  listModels, queueAdd, queueBody, queueClear, queueList, queuePause, queueResume, readiness, readinessBody,
} from "@/controller/personalMail.controller";

const router = Router();
router.use(authenticateUser, authorize("spocs.read"));
router.post("/readiness", validate.body(readinessBody), readiness);
router.get("/models", listModels);
router.get("/queue", queueList);
router.post("/queue", validate.body(queueBody), queueAdd);
router.post("/queue/pause", queuePause);
router.post("/queue/resume", queueResume);
router.post("/queue/clear", queueClear);
export default router;
