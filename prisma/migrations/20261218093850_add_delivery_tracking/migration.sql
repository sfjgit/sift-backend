-- CreateTable
CREATE TABLE "DeliveryTracking" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdById" TEXT,
    "year" INTEGER NOT NULL,
    "month" INTEGER NOT NULL,
    "week" INTEGER NOT NULL,
    "profileSourcingPlanned" INTEGER NOT NULL DEFAULT 0,
    "profileSourcingAchieved" INTEGER NOT NULL DEFAULT 0,
    "clientSelectionPlanned" INTEGER NOT NULL DEFAULT 0,
    "clientSelectionAchieved" INTEGER NOT NULL DEFAULT 0,
    "clientSubmissionPlanned" INTEGER NOT NULL DEFAULT 0,
    "clientSubmissionAchieved" INTEGER NOT NULL DEFAULT 0,
    "ndaReleasedPlanned" INTEGER NOT NULL DEFAULT 0,
    "ndaReleasedAchieved" INTEGER NOT NULL DEFAULT 0,
    "candidateReachoutsPlanned" INTEGER NOT NULL DEFAULT 0,
    "candidateReachoutsAchieved" INTEGER NOT NULL DEFAULT 0,
    "closuresPlanned" INTEGER NOT NULL DEFAULT 0,
    "closuresAchieved" INTEGER NOT NULL DEFAULT 0,
    "crmUpdated" BOOLEAN NOT NULL DEFAULT false,
    "remarks" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DeliveryTracking_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DeliveryTracking_tenantId_year_week_idx" ON "DeliveryTracking"("tenantId", "year", "week");

-- CreateIndex
CREATE INDEX "DeliveryTracking_tenantId_year_month_idx" ON "DeliveryTracking"("tenantId", "year", "month");

-- CreateIndex
CREATE INDEX "DeliveryTracking_userId_year_week_idx" ON "DeliveryTracking"("userId", "year", "week");

-- CreateIndex
CREATE UNIQUE INDEX "DeliveryTracking_tenantId_userId_year_week_key" ON "DeliveryTracking"("tenantId", "userId", "year", "week");

-- AddForeignKey
ALTER TABLE "DeliveryTracking" ADD CONSTRAINT "DeliveryTracking_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeliveryTracking" ADD CONSTRAINT "DeliveryTracking_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeliveryTracking" ADD CONSTRAINT "DeliveryTracking_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
