// File: spoc.routes.ts
// Path: src/routes/spoc.routes.ts

import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate, idParams } from "@/validators/validator";
import { leadBody, leadBulkBody, setLead, setLeadBulk, spocMessages } from "@/controller/lead.controller";
import { raiseRelease, releaseRequestBody } from "@/controller/spocRelease.controller";
import { listCalls, logCall, logCallBody } from "@/controller/callPriority.controller";
import {
  assignSpocBody,
  bulkAssignSpocsBody,
  bulkUpdateSpocsBody,
  createSpocBody,
  listSpocsQuery,
  spocApprovalBody,
  updateSpocBody,
  addSpocContactBody,
  contactIdParams,
  setContactStatusBody,
  mergeSpocBody,
} from "@/validators/client.validators";
import {
  listSpocs,
  spocFilterOptions,
  spocStats,
  getSpocById,
  createSpoc,
  updateSpoc,
  assignSpoc,
  deleteSpoc,
  bulkAssignSpocs,
  decideSpocApproval,
  bulkUpdateSpocs,
  toggleSpocKeyAccount,
  listSpocContacts,
  addSpocContact,
  updateSpocContact,
  mergeSpoc,
} from "@/controller/spoc.controller";

const router = Router();
const read = authorize("spocs.read");

router.use(authenticateUser);

router.get("/", read, validate.query(listSpocsQuery), listSpocs);
router.get("/stats", read, validate.query(listSpocsQuery), spocStats);
// what goes IN the filter dropdowns — CASPA's filter_options
router.get("/filter-options", read, spocFilterOptions);
router.post("/", authorize("spocs.create"), validate.body(createSpocBody), createSpoc);

// bulk — before /:id so "bulk-assign" isn't read as an id
router.patch(
  "/bulk-assign",
  authorize("spocs.assign"),
  validate.body(bulkAssignSpocsBody),
  bulkAssignSpocs,
);

router.patch(
  "/bulk-update",
  authorize("spocs.update"),
  validate.body(bulkUpdateSpocsBody),
  bulkUpdateSpocs,
);

router.post(
  "/approval",
  authorize("spocs.approve"),
  validate.body(spocApprovalBody),
  decideSpocApproval,
);

// one email / phone / LinkedIn of a person — before /:id so "contacts" isn't read as an id
router.patch(
  "/contacts/:contactId",
  authorize("spocs.update"),
  validate.request({ params: contactIdParams, body: setContactStatusBody }),
  updateSpocContact,
);

// out of scope = 404, never 403
router.get("/:id", read, validate.params(idParams), getSpocById);
router.get("/:id/contacts", read, validate.params(idParams), listSpocContacts);
router.post(
  "/:id/contacts",
  authorize("spocs.update"),
  validate.request({ params: idParams, body: addSpocContactBody }),
  addSpocContact,
);
// super admin: merge a duplicate row of the same person at the same client into this SPOC
router.post(
  "/:id/merge",
  authorize("spocs.update"),
  validate.request({ params: idParams, body: mergeSpocBody }),
  mergeSpoc,
);
router.patch(
  "/:id",
  authorize("spocs.update"),
  validate.request({ params: idParams, body: updateSpocBody }),
  updateSpoc,
);
router.patch(
  "/:id/assign",
  authorize("spocs.assign"),
  validate.request({ params: idParams, body: assignSpocBody }),
  assignSpoc,
);
// personal key-account star (one holder per SPOC)
router.post("/:id/key-account", authorize("spocs.update"), validate.params(idParams), toggleSpocKeyAccount);
// lead qualification — MQL / SQL / Call Priority (CASPA's marks)
router.patch("/:id/lead", authorize("spocs.update"), validate.request({ params: idParams, body: leadBody }), setLead);
router.post("/lead/bulk", authorize("spocs.update"), validate.body(leadBulkBody), setLeadBulk);
// campaign messages sent to this SPOC — CASPA's message history / "WhatsApp Msgs"
router.get("/:id/calls", read, validate.params(idParams), listCalls);
router.post("/:id/calls", authorize("spocs.update"), validate.request({ params: idParams, body: logCallBody }), logCall);
router.get("/:id/messages", authorize("spocs.read"), validate.params(idParams), spocMessages);
// raise a release (give up) or takeover (claim) request on this SPOC
router.post("/:id/release-request", authorize("spocs.read"), validate.request({ params: idParams, body: releaseRequestBody }), raiseRelease);
router.delete("/:id", authorize("spocs.delete"), validate.params(idParams), deleteSpoc);

export default router;
