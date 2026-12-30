// File: dashboard.routes.ts
// Path: src/routes/dashboard.routes.ts
//
// The CEO dashboard's figures — coverage: reach and gaps, no money.
// One set of endpoints for every slice; which business unit or service line you want is a
// filter, not a different file (CASPA had six of those, already thousands of lines apart).

import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/validators/validator";
import {
  coverageByQuery,
  coverageQuery,
  coverageReportQuery,
  coverageReportRowsQuery,
  getCoverage,
  getCoverageBy,
  getCoverageReport,
  getCoverageReportClients,
  getCoverageReportSpocs,
  getCoverageTrends,
  getSpocSummary,
  spocSummaryQuery,
} from "@/controller/coverage.controller";
import { scopeClients, scopeClientsQuery } from "@/controller/scopeClients.controller";

const router = Router();
router.use(authenticateUser);
const read = authorize("clients.read");

// the band of figures on top
router.get("/coverage", read, validate.query(coverageQuery), getCoverage);
// the clients behind the Total clients / No SPOC / Assigned cards
router.get("/coverage/clients", read, validate.query(scopeClientsQuery), scopeClients);
// one breakdown (by category, state, designation, sales status, handler, BU, service line)
router.get("/coverage/by", read, validate.query(coverageByQuery), getCoverageBy);
router.get("/coverage/trends", read, getCoverageTrends);
// SL1 — CASPA's SPOC Summary: per designation / role, with email / mobile / LinkedIn gaps
router.get("/coverage/spoc-summary", read, validate.query(spocSummaryQuery), getSpocSummary);
// the coverage matrix — CASPA's Category Report, groupable
router.get("/coverage/report", read, validate.query(coverageReportQuery), getCoverageReport);
// the clients / SPOCs behind one of its numbers
router.get("/coverage/report/clients", read, validate.query(coverageReportRowsQuery), getCoverageReportClients);
router.get("/coverage/report/spocs", authorize("spocs.read"), validate.query(coverageReportRowsQuery), getCoverageReportSpocs);

export default router;
