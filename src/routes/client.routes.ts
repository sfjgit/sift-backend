// File: client.routes.ts
// Path: src/routes/client.routes.ts

import { clientHistory, journeyQuery } from "@/controller/journey.controller";
import { Router } from "express";
import { clientProgrammes, programmeClients, programmeClientsQuery } from "@/controller/programmes.controller";
import { authenticateUser } from "@/middleware/auth";
import { authorize, requireSuperAdmin } from "@/middleware/authorize";
import { validate, idParams } from "@/validators/validator";
import {
  bulkAssignBody,
  bulkClientStatusBody,
  setAssignmentsBody,
  clientActivitiesQuery,
  clientNoteBody,
  updateNoteBody,
  listTasksQuery,
  createTaskBody,
  updateTaskBody,
  taskParams,
  interactionBody,
  clientStatusBody,
  createLocationBody,
  createCsrProgramBody,
  csrProgramParams,
  updateCsrProgramBody,
  documentParams,
  financialParams,
  listClientsQuery,
  clientFacetsQuery,
  locationParams,
  noteParams,
  saveTechnologyBody,
  technologyParams,
  saveCorporateFinancialBody,
  saveCsrFinancialBody,
  updateLocationBody,
  uploadDocumentBody,
} from "@/validators/client.validators";
import { createCsrProgram, removeCsrProgram, updateCsrProgram } from "@/controller/csrProgram.controller";
import {
  listClients,
  clientFacets,
  getClientById,
  createClient,
  updateClient,
  toggleClientKeyAccount,
  updateClientStatus,
  deleteClient,
  listClientActivities,
  addClientNote,
  clientStats,
  deleteClientNote,
  updateClientNote,
  addClientLocation,
  updateClientLocation,
  removeClientLocation,
  saveClientTechnology,
  removeClientTechnology,
  bulkUpdateClientStatus,
  getClientDocumentUrl,
  uploadClientDocument,
  removeClientDocument,
  saveCsrFinancial,
  removeCsrFinancial,
  saveCorporateFinancial,
  removeCorporateFinancial,
} from "@/controller/client.controller";
import { getClientMap } from "@/controller/clientMap.controller";
import { getExportDetails } from "@/controller/clientExport.controller";
import {
  checkClientWebsite,
  checkWebsiteBody,
  getWebsiteHistory,
  replaceClientWebsite,
  replaceWebsiteBody,
} from "@/controller/website.controller";
import { singleFile } from "@/middleware/upload";
import { bulkAssignClients, listClientAssignments, setClientAssignments } from "@/controller/clientAssignment.controller";
import { lineSalesBody, listLineSales, saveLineSales } from "@/controller/lineSales.controller";
import { createClientFullBody, updateClientFullBody } from "@/validators/clientGovt.validators";

import {
  listClientTasks,
  createClientTask,
  updateClientTask,
  deleteClientTask,
  logClientInteraction,
} from "@/controller/clientWork.controller";

import {
  decideMeeting,
  deleteMeetingFile,
  getMeeting,
  meetingApprovalBody,
  meetingBody,
  meetingFileBody,
  meetingFileParams,
  meetingFileUrl,
  meetingParams,
  saveMeeting,
  uploadMeetingFile,
} from "@/controller/meeting.controller";
import { clientCampaigns } from "@/controller/lead.controller";
import { campaignReportQuery, clientCampaignReport, clientWhatsapp } from "@/controller/clientReach.controller";

const router = Router();
const read = authorize("clients.read");

router.use(authenticateUser);

router.get("/", read, validate.query(listClientsQuery), listClients);
router.get("/stats", read, validate.query(listClientsQuery), clientStats);
// one column's values with client counts (the column-header filters); same filters as the list
router.get("/facets", read, validate.query(clientFacetsQuery), clientFacets);
router.post("/", authorize("clients.create"), validate.body(createClientFullBody), createClient);

// bulk — before /:id so "bulk-status" isn't read as an id
router.patch(
  "/bulk-status",
  authorize("clients.approve"),
  validate.body(bulkClientStatusBody),
  bulkUpdateClientStatus,
);

router.post("/assign", authorize("clients.assign"), validate.body(bulkAssignBody), bulkAssignClients);
// the KaaS / TaaS salespeople of B2B clients (CASPA assign_kaas / assign_taas)
router.post("/line-sales", authorize("clients.assign"), validate.body(lineSalesBody), saveLineSales);
// the 3D office map — before /:id so "map" isn't read as an id
router.get("/map", read, getClientMap);
// CASPA program_clients: CSR-list clients with / without Skilling or Placement (CSV for admins)
router.get("/programmes", read, validate.query(programmeClientsQuery), programmeClients);
// CASPA client_programs: one client's Skilling Programs + Placement Execution
router.get("/:id/programmes", read, validate.params(idParams), clientProgrammes);
// the nested data behind an export (extra sheets) — read-only
// exports are for the super admin only
router.post("/export-details", read, requireSuperAdmin, getExportDetails);
// the website: replace it (old one kept in the history), and the history
router.post(
  "/:id/website",
  authorize("clients.update"),
  validate.request({ params: idParams, body: replaceWebsiteBody }),
  replaceClientWebsite,
);
router.get("/:id/website-history", read, validate.params(idParams), getWebsiteHistory);
router.post(
  "/:id/website/check",
  authorize("clients.update"),
  validate.request({ params: idParams, body: checkWebsiteBody }),
  checkClientWebsite,
);

router.get("/:id", read, validate.params(idParams), getClientById);
// my key-account star — a personal mark, so seeing the client is enough
router.post("/:id/key-account", read, validate.params(idParams), toggleClientKeyAccount);
router.get("/:id/assignments", read, validate.params(idParams), listClientAssignments);
router.get("/:id/line-sales", read, validate.params(idParams), listLineSales);
// CASPA client_campaigns / client_wa: every email + WhatsApp campaign that reached this client's SPOCs
router.get("/:id/campaigns", authorize("spocs.read"), validate.params(idParams), clientCampaigns);
// the same for the dashboard's pop-ups, planned mails too, and the WhatsApp messages one by one
router.get("/:id/campaign-report", authorize("spocs.read"), validate.params(idParams), validate.query(campaignReportQuery), clientCampaignReport);
router.get("/:id/whatsapp", authorize("spocs.read"), validate.params(idParams), clientWhatsapp);
// CASPA "Client & SPOC history": one timeline of everything, every SPOC of the client
router.get("/:id/history", authorize("spocs.read"), validate.params(idParams), validate.query(journeyQuery), clientHistory);
router.put(
  "/:id/assignments",
  authorize("clients.assign"),
  validate.request({ params: idParams, body: setAssignmentsBody }),
  setClientAssignments,
);
router.patch(
  "/:id",
  authorize("clients.update"),
  validate.request({ params: idParams, body: updateClientFullBody }),
  updateClient,
);
router.patch(
  "/:id/status",
  authorize("clients.approve"),
  validate.request({ params: idParams, body: clientStatusBody }),
  updateClientStatus,
);
router.delete("/:id", authorize("clients.delete"), validate.params(idParams), deleteClient);

router.get(
  "/:id/activities",
  read,
  validate.request({ params: idParams, query: clientActivitiesQuery }),
  listClientActivities,
);

// documents — presigned read URL, never the raw S3 key
router.get(
  "/:id/documents/:documentId/url",
  authorize("client_documents.read"),
  validate.params(documentParams),
  getClientDocumentUrl,
);

router.post(
  "/:id/documents",
  authorize("client_documents.upload"),
  singleFile,
  validate.request({ params: idParams, body: uploadDocumentBody }),
  uploadClientDocument,
);
router.delete(
  "/:id/documents/:documentId",
  authorize("client_documents.delete"),
  validate.params(documentParams),
  removeClientDocument,
);

// financials — CSR figures and company figures, one row per FY
router.put(
  "/:id/financials",
  authorize("client_financials.update"),
  validate.request({ params: idParams, body: saveCsrFinancialBody }),
  saveCsrFinancial,
);
router.delete(
  "/:id/financials/:financialId",
  authorize("client_financials.update"),
  validate.params(financialParams),
  removeCsrFinancial,
);
router.put(
  "/:id/corporate-financials",
  authorize("client_financials.update"),
  validate.request({ params: idParams, body: saveCorporateFinancialBody }),
  saveCorporateFinancial,
);
router.delete(
  "/:id/corporate-financials/:financialId",
  authorize("client_financials.update"),
  validate.params(financialParams),
  removeCorporateFinancial,
);

// CSR programmes — the project table of the annual CSR report
router.post(
  "/:id/csr-programs",
  authorize("client_programs.create"),
  validate.request({ params: idParams, body: createCsrProgramBody }),
  createCsrProgram,
);
router.patch(
  "/:id/csr-programs/:programId",
  authorize("client_programs.update"),
  validate.request({ params: csrProgramParams, body: updateCsrProgramBody }),
  updateCsrProgram,
);
router.delete(
  "/:id/csr-programs/:programId",
  authorize("client_programs.delete"),
  validate.params(csrProgramParams),
  removeCsrProgram,
);

// notes — read with the client; delete: own notes, or anyone's with client_notes.delete_any
router.post(
  "/:id/notes",
  authorize("client_notes.create"),
  validate.request({ params: idParams, body: clientNoteBody }),
  addClientNote,
);
router.patch(
  "/:id/notes/:noteId",
  authorize("client_notes.create"),
  validate.request({ params: noteParams, body: updateNoteBody }),
  updateClientNote,
);
router.delete("/:id/notes/:noteId", read, validate.params(noteParams), deleteClientNote);

// tasks / calls / meetings and the quick contact log — anyone who can add notes
const work = authorize("client_notes.create");
router.get("/:id/tasks", read, validate.request({ params: idParams, query: listTasksQuery }), listClientTasks);
router.post("/:id/tasks", work, validate.request({ params: idParams, body: createTaskBody }), createClientTask);
router.patch("/:id/tasks/:taskId", work, validate.request({ params: taskParams, body: updateTaskBody }), updateClientTask);
router.delete("/:id/tasks/:taskId", work, validate.params(taskParams), deleteClientTask);
router.post("/:id/interactions", work, validate.request({ params: idParams, body: interactionBody }), logClientInteraction);

// the full meeting behind a MEETING task (CASPA meeting form) + files + lead approval
router.get("/:id/tasks/:taskId/meeting", read, validate.params(meetingParams), getMeeting);
router.put("/:id/tasks/:taskId/meeting", work, validate.request({ params: meetingParams, body: meetingBody }), saveMeeting);
router.post("/:id/tasks/:taskId/meeting/files", work, singleFile, validate.request({ params: meetingParams, body: meetingFileBody }), uploadMeetingFile);
router.get("/:id/tasks/:taskId/meeting/files/:fileId/url", read, validate.params(meetingFileParams), meetingFileUrl);
router.delete("/:id/tasks/:taskId/meeting/files/:fileId", work, validate.params(meetingFileParams), deleteMeetingFile);
router.post("/:id/tasks/:taskId/meeting/approval", read, validate.request({ params: meetingParams, body: meetingApprovalBody }), decideMeeting);

// locations + technologies
router.post(
  "/:id/locations",
  authorize("client_locations.create"),
  validate.request({ params: idParams, body: createLocationBody }),
  addClientLocation,
);
router.patch(
  "/:id/locations/:locationId",
  authorize("client_locations.update"),
  validate.request({ params: locationParams, body: updateLocationBody }),
  updateClientLocation,
);
router.delete(
  "/:id/locations/:locationId",
  authorize("client_locations.delete"),
  validate.params(locationParams),
  removeClientLocation,
);

router.put(
  "/:id/technologies",
  authorize("client_technologies.update"),
  validate.request({ params: idParams, body: saveTechnologyBody }),
  saveClientTechnology,
);
router.delete(
  "/:id/technologies/:technologyId",
  authorize("client_technologies.delete"),
  validate.params(technologyParams),
  removeClientTechnology,
);

export default router;
