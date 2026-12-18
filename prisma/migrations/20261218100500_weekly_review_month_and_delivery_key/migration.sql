-- DropIndex
DROP INDEX "DeliveryTracking_tenantId_userId_year_week_key";

-- DropIndex
DROP INDEX "DeliveryTracking_tenantId_year_week_idx";

-- DropIndex
DROP INDEX "DeliveryTracking_userId_year_week_idx";

-- DropIndex
DROP INDEX "WeeklyReview_businessUnitId_year_week_idx";

-- DropIndex
DROP INDEX "WeeklyReview_tenantId_userId_year_week_businessUnitId_key";

-- DropIndex
DROP INDEX "WeeklyReview_tenantId_year_week_idx";

-- DropIndex
DROP INDEX "WeeklyReview_userId_year_week_idx";

-- AlterTable
ALTER TABLE "WeeklyReview" ADD COLUMN     "month" INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE INDEX "DeliveryTracking_tenantId_year_month_week_idx" ON "DeliveryTracking"("tenantId", "year", "month", "week");

-- CreateIndex
CREATE INDEX "DeliveryTracking_userId_year_month_week_idx" ON "DeliveryTracking"("userId", "year", "month", "week");

-- CreateIndex
CREATE UNIQUE INDEX "DeliveryTracking_tenantId_userId_year_month_week_key" ON "DeliveryTracking"("tenantId", "userId", "year", "month", "week");

-- CreateIndex
CREATE INDEX "WeeklyReview_tenantId_year_month_week_idx" ON "WeeklyReview"("tenantId", "year", "month", "week");

-- CreateIndex
CREATE INDEX "WeeklyReview_userId_year_month_week_idx" ON "WeeklyReview"("userId", "year", "month", "week");

-- CreateIndex
CREATE INDEX "WeeklyReview_businessUnitId_year_month_week_idx" ON "WeeklyReview"("businessUnitId", "year", "month", "week");

-- CreateIndex
CREATE UNIQUE INDEX "WeeklyReview_tenantId_userId_year_month_week_businessUnitId_key" ON "WeeklyReview"("tenantId", "userId", "year", "month", "week", "businessUnitId");

