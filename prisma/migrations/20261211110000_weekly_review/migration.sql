-- Weekly Plan & Review (11 Dec 2026) — CASPA meeting_review_form.php, cleaned up.
-- One row per salesperson per business unit per ISO week: this week's actuals + next week's plan.

CREATE TYPE "WeeklyReviewStatus" AS ENUM ('DRAFT', 'SUBMITTED');

CREATE TABLE "WeeklyReview" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "businessUnitId" TEXT NOT NULL,
  "year" INTEGER NOT NULL,
  "week" INTEGER NOT NULL,
  "virtualMeetings" INTEGER NOT NULL DEFAULT 0,
  "inpersonMeetings" INTEGER NOT NULL DEFAULT 0,
  "emailsPlanned" INTEGER NOT NULL DEFAULT 0,
  "dataGrabbing" INTEGER NOT NULL DEFAULT 0,
  "proposalSubmittedNo" INTEGER NOT NULL DEFAULT 0,
  "proposalSubmittedRs" DECIMAL(16,2) NOT NULL DEFAULT 0,
  "proposalClosedNo" INTEGER NOT NULL DEFAULT 0,
  "proposalClosedRs" DECIMAL(16,2) NOT NULL DEFAULT 0,
  "nextVirtualMeetings" INTEGER NOT NULL DEFAULT 0,
  "nextInpersonMeetings" INTEGER NOT NULL DEFAULT 0,
  "nextEmailsPlanned" INTEGER NOT NULL DEFAULT 0,
  "nextDataGrabbing" INTEGER NOT NULL DEFAULT 0,
  "nextProposalSubmitNo" INTEGER NOT NULL DEFAULT 0,
  "nextProposalSubmitRs" DECIMAL(16,2) NOT NULL DEFAULT 0,
  "nextProposalCloseNo" INTEGER NOT NULL DEFAULT 0,
  "nextProposalCloseRs" DECIMAL(16,2) NOT NULL DEFAULT 0,
  "serviceLineData" JSONB,
  "remarks" TEXT,
  "closingNotes" JSONB,
  "status" "WeeklyReviewStatus" NOT NULL DEFAULT 'DRAFT',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "WeeklyReview_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "WeeklyReview_tenantId_userId_year_week_businessUnitId_key" ON "WeeklyReview"("tenantId", "userId", "year", "week", "businessUnitId");
CREATE INDEX "WeeklyReview_tenantId_year_week_idx" ON "WeeklyReview"("tenantId", "year", "week");
CREATE INDEX "WeeklyReview_userId_year_week_idx" ON "WeeklyReview"("userId", "year", "week");
CREATE INDEX "WeeklyReview_businessUnitId_year_week_idx" ON "WeeklyReview"("businessUnitId", "year", "week");
ALTER TABLE "WeeklyReview" ADD CONSTRAINT "WeeklyReview_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "WeeklyReview" ADD CONSTRAINT "WeeklyReview_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "WeeklyReview" ADD CONSTRAINT "WeeklyReview_businessUnitId_fkey" FOREIGN KEY ("businessUnitId") REFERENCES "BusinessUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
