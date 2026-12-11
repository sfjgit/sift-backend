// File: assignment.routes.ts
// Path: src/routes/assignment.routes.ts
//
// Who works which client, and who owns which SPOC — CASPA's client_assignment_report.php.
// Separate from /handovers on purpose: an assignment is a state you edit, a handover is an
// event you record because somebody left.

import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/validators/validator";
import {
  assignmentQuery,
  listAssignments,
  transferAssignments,
  transferBody,
} from "@/controller/assignment.controller";

const router = Router();
router.use(authenticateUser);

// the five tabs: Assigned Clients · Assigned SPOCs · Unassigned Clients · Unassigned SPOCs · History
router.get("/", authorize("clients.read"), validate.query(assignmentQuery), listAssignments);
// "Transfer Client + SPOCs" — both move together, in one transaction
router.post("/transfer", authorize("clients.assign"), validate.body(transferBody), transferAssignments);

export default router;
