// File: deliveryTracking.routes.ts
// Path: src/routes/deliveryTracking.routes.ts
//
// Delivery / Recruitment tracking (CASPA delivery_tracking_report.php). Everyone files their own;
// a manager sees and files for their reporting line. Guarded by clients.read (sales/delivery staff).

import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/validators/validator";
import {
  deleteTracking,
  getReport,
  reportQuery,
  saveTracking,
  trackingBody,
} from "@/controller/deliveryTracking.controller";

const router = Router();
router.use(authenticateUser);
const read = authorize("clients.read");

router.get("/", read, validate.query(reportQuery), getReport);
router.put("/", read, validate.body(trackingBody), saveTracking);
router.delete("/:id", read, deleteTracking);

export default router;
