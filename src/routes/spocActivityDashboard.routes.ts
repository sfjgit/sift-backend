// File: spocActivityDashboard.routes.ts
// Path: src/routes/spocActivityDashboard.routes.ts
//
// CASPA 📋 SPOC Activity dashboard (spoc_activity_dashboard.php).
import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/validators/validator";
import {
  spocActivityClients, spocActivityClientsQuery, spocActivityDashboard, spocActivityExport, spocActivityQuery,
} from "@/controller/spocActivityDashboard.controller";

const router = Router();
router.use(authenticateUser);
router.get("/", authorize("spocs.read"), validate.query(spocActivityQuery), spocActivityDashboard);
router.get("/clients", authorize("spocs.read"), validate.query(spocActivityClientsQuery), spocActivityClients);
router.get("/export", authorize("spocs.read"), validate.query(spocActivityQuery), spocActivityExport);
export default router;
