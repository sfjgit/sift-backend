// File: leads.routes.ts
// Path: src/routes/leads.routes.ts
import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { idParams, validate } from "@/validators/validator";
import { singleFile } from "@/middleware/upload";
import { createMql, listMql, mqlBody, mqlFile, mqlQuery } from "@/controller/mql.controller";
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
// D8 — CASPA B2G "Add MQL" (with its PDF) + "🎯 My MQL"; access is checked in the controller
router.get("/mql", authorize("spocs.read"), validate.query(mqlQuery), listMql);
// recording an MQL is a lead mark, like MQL / SQL on a SPOC: spocs.update (was read-only access)
router.post("/mql", authorize("spocs.update"), singleFile, validate.body(mqlBody), createMql);
router.get("/mql/:id/file", authorize("spocs.read"), validate.params(idParams), mqlFile);
export default router;
