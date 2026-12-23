// File: weeklyReview.routes.ts
// Path: src/routes/weeklyReview.routes.ts
//
// Weekly Plan & Review (CASPA meeting_review_form.php). Everyone fills their own; a lead reads
// the team roll-up. Guarded by clients.read (sales staff) — it is a sales discipline tool.

import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/validators/validator";
import {
  consolidationBody,
  getMyWeek,
  getPeriods,
  getTeamWeek,
  periodQuery,
  saveConsolidation,
  saveWeek,
  weeklyReviewBody,
} from "@/controller/weeklyReview.controller";

const router = Router();
router.use(authenticateUser);
const read = authorize("clients.read");

router.get("/", read, validate.query(periodQuery), getMyWeek);
// the (year, month) periods that have data — so the page can open where data exists
router.get("/periods", read, validate.query(periodQuery), getPeriods);
router.put("/", read, validate.body(weeklyReviewBody), saveWeek);
// the week's narrative consolidation (CASPA Step 2) — one write for the whole week
router.put("/consolidation", read, validate.body(consolidationBody), saveConsolidation);
// the team roll-up is for people who manage others (same scope as handovers / assignments)
router.get("/team", authorize("clients.assign"), validate.query(periodQuery), getTeamWeek);

export default router;
