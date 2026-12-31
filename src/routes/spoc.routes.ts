// File: spoc.routes.ts
// Path: src/routes/spoc.routes.ts

import { Router } from "express";
import { spocActivity } from "@/controller/spocActivity.controller";
import { facetQuery, spocFacet } from "@/controller/spocFacet.controller";
import { createIdList, idListBody, idListInfo } from "@/controller/spocIdList.controller";
import { waMessages, waSummary, waSummaryQuery } from "@/controller/spocWhatsApp.controller";
import { senderReport, senderReportList, senderReportListQuery, senderReportQuery } from "@/controller/senderReport.controller";
import { waCounts, waCountsQuery, waList, waListQuery } from "@/controller/waStatus.controller";
import { waReport, waReportQuery } from "@/controller/waReport.controller";
import { channelList, channelListQuery, linkedinList, linkedinListQuery, mailStatus, mailStatusClients, mailStatusClientsQuery, mailStatusLast, mailStatusLastBody, mailStatusQuery } from "@/controller/mailStatus.controller";
import {
  assignedClientsBody,
  assignedPickBody,
  assignedReport,
  assignedReportClients,
  assignedReportQuery,
  assignedReportSpocs,
  assignedReportTotal,
  assignedSpocsBody,
} from "@/controller/assignedReport.controller";
import { csrSpentClients, csrSpentQuery } from "@/controller/programmes.controller";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate, idParams } from "@/validators/validator";
import { leadBody, leadBulkBody, setLead, setLeadBulk, spocMessages } from "@/controller/lead.controller";
import { raiseRelease, releaseRequestBody } from "@/controller/spocRelease.controller";
import { listCalls, logCall, logCallBody } from "@/controller/callPriority.controller";
import { spocJourney } from "@/controller/journey.controller";
import {
  breakdownQuery,
  clientSummary,
  clientSummaryExportQuery,
  clientSummaryQuery,
  exportClientSummary,
  spocBreakdown,
} from "@/controller/clientSummary.controller";
import { campaignCountsBody, clientCampaignCounts, clientSummarySpocs, clientSummarySpocsQuery, spocHistoryHead } from "@/controller/clientReach.controller";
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
  spocRowExtras,
  spocRowExtrasBody,
  spocFilterOptions,
  spocSegmentCounts,
  spocStats,
  exportSpocs,
  exportSelectedSpocs,
  exportSelectedBody,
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
import { depTabs } from "@/controller/depTabs.controller";
import { clientCins, clientCinsBody } from "@/controller/rosterColumns.controller";
import { waGate } from "@/services/waRules.service";

const router = Router();
const read = authorize("spocs.read");

router.use(authenticateUser);

router.get("/", read, validate.query(listSpocsQuery), listSpocs);
router.post("/row-extras", read, validate.body(spocRowExtrasBody), spocRowExtras);
router.post("/client-cins", read, validate.body(clientCinsBody), clientCins);
router.post("/client-campaign-counts", read, validate.body(campaignCountsBody), clientCampaignCounts);
router.get("/stats", read, validate.query(listSpocsQuery), spocStats);
// CASPA "Summary": the filtered SPOC slice grouped by client (+ its CSV export)
// CASPA breakdown cards: SPOCs · Clients · Camp C · Camp S · WA by category / state / CSR category
router.get("/breakdown", authorize("spocs.read"), validate.query(breakdownQuery), spocBreakdown);
// CASPA csrListOverlay: clients behind the filtered SPOCs with their CSR Spent (picked FY, else latest)
router.get("/csr-spent", authorize("client_financials.read"), validate.query(csrSpentQuery), csrSpentClients);
// CASPA 🧭 Assigned Report: Sales Person × Client Category × Developer (+ the SPOCs behind a number)
router.get("/assigned-report", authorize("spocs.read"), validate.query(assignedReportQuery), assignedReport);
router.post("/assigned-report/total", authorize("spocs.read"), validate.request({ query: assignedReportQuery, body: assignedPickBody }), assignedReportTotal);
router.post("/assigned-report/clients", authorize("spocs.read"), validate.request({ query: assignedReportQuery, body: assignedClientsBody }), assignedReportClients);
router.post("/assigned-report/spocs", authorize("spocs.read"), validate.request({ query: assignedReportQuery, body: assignedSpocsBody }), assignedReportSpocs);
router.get("/client-summary", authorize("spocs.read"), validate.query(clientSummaryQuery), clientSummary);
router.get("/client-summary/spocs", authorize("spocs.read"), validate.query(clientSummarySpocsQuery), clientSummarySpocs);
router.get("/client-summary/export", authorize("spocs.export"), validate.query(clientSummaryExportQuery), exportClientSummary);
router.get("/export", authorize("spocs.export"), validate.query(listSpocsQuery.omit({ page: true, limit: true })), exportSpocs);
router.post("/export", authorize("spocs.export"), validate.body(exportSelectedBody), exportSelectedSpocs);
// what goes IN the filter dropdowns — CASPA's filter_options
router.get("/filter-options", read, spocFilterOptions);
// one dropdown's values under the other filters — CASPA's faceted filter_options
router.get("/facet", read, validate.query(facetQuery), spocFacet);
// the segment tabs' sizes under the filters set
router.get("/segments", read, validate.query(listSpocsQuery), spocSegmentCounts);
router.get("/dep-tabs", read, validate.query(listSpocsQuery), depTabs);
// CASPA's "Client / SPOC IDs" upload filter (admins + developers; checked in the controller)
router.post("/id-lists", read, validate.body(idListBody), createIdList);
// CASPA's WhatsApp filter choices and the summary bar above the table (read only)
router.get("/wa-messages", read, waMessages);
router.get("/wa-summary", read, validate.query(waSummaryQuery), waSummary);
// CASPA campaign screen: Mail Status (contact stages) + Coverage (done / not done clients)
router.get("/mail-status", read, validate.query(mailStatusQuery), mailStatus);
router.get("/mail-status/clients", read, validate.query(mailStatusClientsQuery), mailStatusClients);
router.post("/mail-status/last", read, validate.body(mailStatusLastBody), mailStatusLast);
router.get("/channels", read, validate.query(channelListQuery), channelList);
// G1 WhatsApp Status (CASPA wa_camp_counts / wa_camp_list)
router.get("/wa-camp/counts", read, waGate("status"), validate.query(waCountsQuery), waCounts);
router.get("/wa-camp/list", read, waGate((req) => (req.query.meet ? "meet" : "status")), validate.query(waListQuery), waList); // G12: 📅 Calendly tab = meet
// G5 WhatsApp Report (CASPA wa_report)
router.get("/wa-report", read, waGate("report"), validate.query(waReportQuery), waReport);
router.get("/linkedin", read, validate.query(linkedinListQuery), linkedinList);
// CASPA Sender Report: mails by sender domain / email, and the mails behind a number
router.get("/sender-report", read, validate.query(senderReportQuery), senderReport);
router.get("/sender-report/list", read, validate.query(senderReportListQuery), senderReportList);
router.get("/id-lists/:id", read, validate.params(idParams), idListInfo);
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
// CASPA lead journey: reply → meeting → proposal → deal, and everything around it
router.get("/:id/journey", read, validate.params(idParams), spocJourney);
// CASPA SPOC activity pop-up: Comments · Tasks · Sales Status · Emails
router.get("/:id/activity", authorize("spocs.read"), validate.params(idParams), spocActivity);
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
router.get("/:id/history-head", authorize("spocs.read"), validate.params(idParams), spocHistoryHead);
// raise a release (give up) or takeover (claim) request on this SPOC
router.post("/:id/release-request", authorize("spocs.read"), validate.request({ params: idParams, body: releaseRequestBody }), raiseRelease);
router.delete("/:id", authorize("spocs.delete"), validate.params(idParams), deleteSpoc);

export default router;
