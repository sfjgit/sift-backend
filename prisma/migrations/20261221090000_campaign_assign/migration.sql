-- AlterTable
ALTER TABLE "Campaign" ADD COLUMN     "campaignDate" DATE,
ADD COLUMN     "campaignTime" TEXT;

-- AlterTable
ALTER TABLE "CampaignRecipient" ADD COLUMN     "stageContent" JSONB;

-- AlterTable
ALTER TABLE "CampaignTemplate" ADD COLUMN     "businessUnit" TEXT,
ADD COLUMN     "category" TEXT,
ADD COLUMN     "designationGroup" TEXT,
ADD COLUMN     "legacyCaspaId" INTEGER,
ADD COLUMN     "priority" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "serviceLine" TEXT;

-- CreateTable
CREATE TABLE "SenderMailbox" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "ownerId" TEXT,
    "businessUnit" TEXT,
    "serviceLine" TEXT,
    "templateType" TEXT,
    "category" TEXT,
    "health" TEXT,
    "healthUpdatedAt" TIMESTAMP(3),
    "purchasedAt" TIMESTAMP(3),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "addedById" TEXT,
    "legacyCaspaId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SenderMailbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Holiday" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "name" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Holiday_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SenderMailbox_tenantId_ownerId_idx" ON "SenderMailbox"("tenantId", "ownerId");

-- CreateIndex
CREATE INDEX "SenderMailbox_tenantId_email_idx" ON "SenderMailbox"("tenantId", "email");

-- CreateIndex
CREATE UNIQUE INDEX "SenderMailbox_tenantId_legacyCaspaId_key" ON "SenderMailbox"("tenantId", "legacyCaspaId");

-- CreateIndex
CREATE UNIQUE INDEX "Holiday_tenantId_date_key" ON "Holiday"("tenantId", "date");

-- CreateIndex
CREATE INDEX "Campaign_tenantId_campaignDate_idx" ON "Campaign"("tenantId", "campaignDate");

-- CreateIndex
CREATE UNIQUE INDEX "CampaignTemplate_tenantId_legacyCaspaId_key" ON "CampaignTemplate"("tenantId", "legacyCaspaId");


-- Backfill: imported campaigns carry CASPA's campaign_date / campaign_time in audience.caspa;
-- sift-made ones take the IST day of their schedule (else of their creation).
UPDATE "Campaign" SET "campaignDate" = (audience->'caspa'->>'date')::date,
                      "campaignTime" = left(audience->'caspa'->>'time', 5)
 WHERE audience->'caspa'->>'date' ~ '^\d{4}-\d{2}-\d{2}$';
UPDATE "Campaign" SET "campaignDate" = (coalesce("scheduledAt", "createdAt") AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date
 WHERE "campaignDate" IS NULL;
