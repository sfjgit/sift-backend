-- DropIndex
DROP INDEX "WeeklyReview_tenantId_userId_year_month_week_businessUnitId_key";

-- AlterTable
ALTER TABLE "WeeklyReview" ADD COLUMN     "serviceLineId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "WeeklyReview_tenantId_userId_year_month_week_businessUnitId_key" ON "WeeklyReview"("tenantId", "userId", "year", "month", "week", "businessUnitId", "serviceLineId");

-- AddForeignKey
ALTER TABLE "WeeklyReview" ADD CONSTRAINT "WeeklyReview_serviceLineId_fkey" FOREIGN KEY ("serviceLineId") REFERENCES "ServiceLine"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ── Data (user, 21 Dec 2026): Business Units are B2B / B2I / B2G; CSR, KaaS, TaaS are SERVICE LINES.
-- The weekly reviews migrated on 18 Dec sat on three wrong BusinessUnit rows (CSR / KaaS / TaaS). CASPA's review
-- streams CSR / KaaS / TaaS are B2B's service lines → BU B2B + that service line.
UPDATE "WeeklyReview" w
SET "businessUnitId" = b2b."id", "serviceLineId" = sl."id"
FROM "BusinessUnit" bad
JOIN "BusinessUnit" b2b ON b2b."tenantId" = bad."tenantId" AND b2b."code" = 'B2B'
JOIN "ServiceLine" sl ON sl."tenantId" = bad."tenantId"
  AND sl."code" = CASE bad."code" WHEN 'CSR' THEN 'CSR' WHEN 'KaaS' THEN 'KAAS' WHEN 'TaaS' THEN 'TAAS' END
WHERE w."businessUnitId" = bad."id" AND bad."code" IN ('CSR', 'KaaS', 'TaaS');

-- the three wrong business units (nothing else uses them)
DELETE FROM "BusinessUnit" bad
WHERE bad."code" IN ('CSR', 'KaaS', 'TaaS')
  AND NOT EXISTS (SELECT 1 FROM "WeeklyReview" w WHERE w."businessUnitId" = bad."id")
  AND NOT EXISTS (SELECT 1 FROM "Client" c WHERE c."businessUnitId" = bad."id")
  AND NOT EXISTS (SELECT 1 FROM "ClientSpoc" s WHERE s."businessUnitId" = bad."id")
  AND NOT EXISTS (SELECT 1 FROM "UserBusinessUnit" u WHERE u."businessUnitId" = bad."id");

-- CASPA's record type "CSR" / "Enterprise" (its enterprise client list) is the B2B business unit
UPDATE "CampaignTemplate" SET "businessUnit" = 'B2B' WHERE upper("businessUnit") IN ('CSR', 'ENTERPRISE');
UPDATE "SenderMailbox" SET "businessUnit" = 'B2B' WHERE upper("businessUnit") IN ('CSR', 'ENTERPRISE');
UPDATE "WaProgramme" SET "recordType" = 'B2B' WHERE upper("recordType") IN ('CSR', 'ENTERPRISE');
