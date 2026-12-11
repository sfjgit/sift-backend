// File: spocRelease.routes.ts
// Path: src/routes/spocRelease.routes.ts
//
// SPOC release / takeover requests (CASPA approve_spocs.php). Raising needs spocs.read;
// deciding needs spocs.assign (a lead).

import { Router } from "express";
import { z } from "zod";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/validators/validator";
import {
  cancelRelease,
  decideBody,
  decideRelease,
  listReleases,
  releaseListQuery,
} from "@/controller/spocRelease.controller";

const router = Router();
router.use(authenticateUser);
const idParams = z.object({ id: z.string().uuid() });

router.get("/", authorize("spocs.read"), validate.query(releaseListQuery), listReleases);
router.post("/:id/decide", authorize("spocs.assign"), validate.request({ params: idParams, body: decideBody }), decideRelease);
router.post("/:id/cancel", authorize("spocs.read"), validate.params(idParams), cancelRelease);

export default router;
