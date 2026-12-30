-- AlterTable
ALTER TABLE "WaCampaignApproval" ADD COLUMN     "planId" TEXT;

-- CreateTable
CREATE TABLE "WaDailyPlan" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "programmeId" TEXT NOT NULL,
    "perDay" INTEGER NOT NULL,
    "fromDate" DATE NOT NULL,
    "toDate" DATE,
    "time" TEXT NOT NULL,
    "skipGot" BOOLEAN NOT NULL DEFAULT true,
    "stopWhenDone" BOOLEAN NOT NULL DEFAULT true,
    "status" TEXT NOT NULL DEFAULT 'active',
    "note" TEXT,
    "lastFor" DATE,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaDailyPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaDailyPlanContact" (
    "id" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "spocId" TEXT NOT NULL,
    "line" TEXT NOT NULL,
    "pos" INTEGER NOT NULL,
    "campaignId" TEXT,
    "day" DATE,
    "leftOut" TEXT,

    CONSTRAINT "WaDailyPlanContact_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WaCampaignApproval_planId_idx" ON "WaCampaignApproval"("planId");

-- CreateIndex
CREATE INDEX "WaDailyPlan_status_lastFor_idx" ON "WaDailyPlan"("status", "lastFor");

-- CreateIndex
CREATE INDEX "WaDailyPlan_tenantId_createdById_idx" ON "WaDailyPlan"("tenantId", "createdById");

-- CreateIndex
CREATE INDEX "WaDailyPlanContact_planId_line_pos_idx" ON "WaDailyPlanContact"("planId", "line", "pos");

-- CreateIndex
CREATE INDEX "WaDailyPlanContact_spocId_idx" ON "WaDailyPlanContact"("spocId");

-- CreateIndex
CREATE UNIQUE INDEX "WaDailyPlanContact_planId_spocId_key" ON "WaDailyPlanContact"("planId", "spocId");

-- AddForeignKey
ALTER TABLE "WaDailyPlan" ADD CONSTRAINT "WaDailyPlan_programmeId_fkey" FOREIGN KEY ("programmeId") REFERENCES "WaProgramme"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaDailyPlanContact" ADD CONSTRAINT "WaDailyPlanContact_planId_fkey" FOREIGN KEY ("planId") REFERENCES "WaDailyPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaDailyPlanContact" ADD CONSTRAINT "WaDailyPlanContact_spocId_fkey" FOREIGN KEY ("spocId") REFERENCES "ClientSpoc"("id") ON DELETE CASCADE ON UPDATE CASCADE;
