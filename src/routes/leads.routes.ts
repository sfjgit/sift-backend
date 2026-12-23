// File: leads.routes.ts
// Path: src/routes/leads.routes.ts
import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { idParams, validate } from "@/validators/validator";
import {
  getLeads,
  leadsQuery,
  createManual,
  deleteManual,
  listManual,
  lookupQuery,
  lookupSpocByEmail,
  manualBody,
  manualQuery,
  updateManual,
} from "@/controller/leads.controller";

const router = Router();
router.use(authenticateUser);
router.get("/", authorize("spocs.read"), validate.query(leadsQuery), getLeads);
// CASPA "＋ Add Pre MQL" + "📞 Added" (who called / when / how / remarks; SPOC By joins Assigned Sales)
router.get(
  "/manual",
  authorize("spocs.read"),
  validate.query(manualQuery),
  listManual,
);
router.get(
  "/manual/lookup",
  authorize("spocs.read"),
  validate.query(lookupQuery),
  lookupSpocByEmail,
);
router.post(
  "/manual",
  authorize("clients.assign"),
  validate.body(manualBody),
  createManual,
);
router.put(
  "/manual/:id",
  authorize("clients.assign"),
  validate.request({ params: idParams, body: manualBody }),
  updateManual,
);
router.delete(
  "/manual/:id",
  authorize("clients.assign"),
  validate.params(idParams),
  deleteManual,
);
export default router;
