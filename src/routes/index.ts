// File: index.ts
// Path: src/routes/index.ts

import handoverRoutes from "@/routes/handover.routes";
import { Router } from "express";
import authRoutes from "./auth.routes";
import meRoutes from "./me.routes";
import userRoutes from "./user.routes";
import roleRoutes from "./role.routes";
import permissionRoutes from "./permission.routes";
import businessUnitRoutes from "./businessUnit.routes";
import { masterRouter } from "./master.routes";
import lookupRoutes from "./lookup.routes";
import clientRoutes from "./client.routes";
import csrAgencyRoutes from "./csrAgency.routes";
import spocRoutes from "./spoc.routes";
import notificationRoutes from "./notification.routes";
import { authLogRoutes, auditLogRoutes } from "./auth-logs.routes";
import impersonationRoutes from "./impersonation.routes";
import reportRoutes from "./report.routes";
import searchRoutes from "./search.routes";
import columnAccessRoutes from "./columnAccess.routes";
import viewRoutes from "./view.routes";
import faqRoutes from "./faq.routes";
import pipelineStepRoutes from "./pipelineStep.routes";
import stepRunRoutes from "./stepRun.routes";
import outreachRoutes from "./outreach.routes";
import integrationRoutes from "./integration.routes";
import alertRoutes from "./alert.routes";
import runQuotaRoutes from "./runQuota.routes";
import geoRoutes from "./geo.routes";
import schemaRoutes from "./schema.routes";
import svcRoutes from "./svc.routes";
import platformRoutes from "./platform.routes";
import websiteRoutes from "./website.routes";
import aiRoutes from "./ai.routes";
import recycleRoutes from "./recycle.routes";
import ticketRoutes from "./ticket.routes";
import { keyAccountRouter, meetingRouter } from "./meeting.routes";
import dashboardRoutes from "./dashboard.routes";
import assignmentRoutes from "./assignment.routes";
import campaignRoutes from "./campaign.routes";
import weeklyReviewRoutes from "./weeklyReview.routes";
import deliveryTrackingRoutes from "./deliveryTracking.routes";
import callPriorityRoutes from "./callPriority.routes";
import spocActivityDashboardRoutes from "./spocActivityDashboard.routes";
import salesReviewRoutes from "./salesReview.routes";
import campaignApprovalRoutes from "./campaignApproval.routes";
import campaignAssignRoutes from "./campaignAssign.routes";
import autoCampaignRoutes from "./autoCampaign.routes";
import personalMailRoutes from "./personalMail.routes";
import leadsRoutes from "./leads.routes";
import repliesRoutes from "./replies.routes";
import whatsappRoutes from "./whatsapp.routes";
import waCampaignRoutes from "./waCampaign.routes";
import spocReleaseRoutes from "./spocRelease.routes";
import { docsEnabled, docsRouter } from "@/docs/docs.routes";

const router = Router();

router.use("/auth", authRoutes);
router.use("/me", meRoutes);
router.use("/website-suggestions", websiteRoutes);

// org + admin
router.use("/users", userRoutes);
router.use("/handovers", handoverRoutes);
router.use("/roles", roleRoutes);
router.use("/permissions", permissionRoutes);
router.use("/business-units", businessUnitRoutes);
router.use("/service-lines", masterRouter("serviceLine", "Service line"));
router.use("/departments", masterRouter("department", "Department"));
router.use("/designations", masterRouter("designation", "Designation"));
router.use("/lookups", lookupRoutes);
router.use("/auth-logs", authLogRoutes);
router.use("/audit-logs", auditLogRoutes);
router.use("/admin", impersonationRoutes);
// Admin › Data map — the database structure, explained, with its history (super admins)
router.use("/schema-map", schemaRoutes);

// CRM
router.use("/clients", clientRoutes);
router.use("/csr-agencies", csrAgencyRoutes);
router.use("/spocs", spocRoutes);
router.use("/notifications", notificationRoutes);
router.use("/pipeline-steps", pipelineStepRoutes);
router.use("/step-runs", stepRunRoutes);
router.use("/outreach", outreachRoutes);
router.use("/integrations", integrationRoutes);
router.use("/system-alerts", alertRoutes);
router.use("/run-quotas", runQuotaRoutes);
router.use("/geo", geoRoutes);
// meetings + key accounts across every client (the web's Meetings and Key accounts pages)
// CEO dashboard figures (coverage: reach and gaps)
router.use("/dashboard", dashboardRoutes);
// who works which client / owns which SPOC (a state); handovers are the event — see above
router.use("/assignments", assignmentRoutes);
// campaigns (we own them; n8n runs them via /svc/campaigns/*)
router.use("/campaigns", campaignRoutes);
// weekly plan & review (sales discipline — CASPA meeting_review_form.php)
router.use("/weekly-review", weeklyReviewRoutes);
// delivery / recruitment tracking (CASPA delivery_tracking_report.php)
router.use("/delivery-tracking", deliveryTrackingRoutes);
router.use("/call-priority", callPriorityRoutes);
router.use("/spoc-activity", spocActivityDashboardRoutes);
router.use("/sales-review", salesReviewRoutes);
router.use("/campaign-approvals", campaignApprovalRoutes);
router.use("/campaign-assign", campaignAssignRoutes);
router.use("/auto-campaign", autoCampaignRoutes);
router.use("/personal-mails", personalMailRoutes);
router.use("/leads", leadsRoutes);
router.use("/replies", repliesRoutes);
router.use("/whatsapp", whatsappRoutes);
router.use("/wa-campaigns", waCampaignRoutes); // G2/G4/G6: scheduled WhatsApp campaigns + 2-level approval
// SPOC release / takeover requests (CASPA approve_spocs.php)
router.use("/spoc-releases", spocReleaseRoutes);
router.use("/meetings", meetingRouter);
router.use("/key-accounts", keyAccountRouter);
router.use("/reports", reportRoutes);
router.use("/search", searchRoutes);

// AI assistant — reads, reports, and action PROPOSALS the person confirms (see action.service)
router.use("/ai", aiRoutes);
router.use("/recycle-bin", recycleRoutes);
router.use("/tickets", ticketRoutes);

// enterprise console — platform admins, every tenant
router.use("/platform", platformRoutes);

// external services — service key, not user JWT
router.use("/svc", svcRoutes);
// per-user + help
router.use("/views", viewRoutes);
router.use("/column-access", columnAccessRoutes);
router.use("/faqs", faqRoutes);

// generated API docs (off on the public deploy unless API_DOCS=on) — keep last
if (docsEnabled()) router.use("/docs", docsRouter(router as unknown as Parameters<typeof docsRouter>[0]));

export default router;
