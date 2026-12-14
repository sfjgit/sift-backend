-- Campaign model reshaped to match CASPA (12 Dec 2026).
--
-- Before: a campaign was ONE message at ONE stage, so doing what CASPA does in a single action
-- (Fresh + FU1..FU5 from a reusable template) meant creating six campaigns.
-- After: a campaign holds one message PER STAGE, built from a reusable template, and a SPOC gets
-- one recipient row per stage — CASPA's tbl_campaign_log shape.
--
-- Safe to run destructively: there were no campaigns, recipients or events in any environment.

-- reusable Fresh + FU1..FU5 sequences (CASPA email_templates, as rows not 12 columns)
CREATE TABLE "CampaignTemplate" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "channel" "CampaignChannel" NOT NULL DEFAULT 'EMAIL',
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CampaignTemplate_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CampaignTemplate_tenantId_name_key" ON "CampaignTemplate"("tenantId", "name");
CREATE INDEX "CampaignTemplate_tenantId_isActive_idx" ON "CampaignTemplate"("tenantId", "isActive");
ALTER TABLE "CampaignTemplate" ADD CONSTRAINT "CampaignTemplate_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CampaignTemplate" ADD CONSTRAINT "CampaignTemplate_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "CampaignTemplateMessage" (
  "id" TEXT NOT NULL,
  "templateId" TEXT NOT NULL,
  "stage" "CampaignStage" NOT NULL,
  "subject" TEXT,
  "body" TEXT NOT NULL,
  CONSTRAINT "CampaignTemplateMessage_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CampaignTemplateMessage_templateId_stage_key" ON "CampaignTemplateMessage"("templateId", "stage");
ALTER TABLE "CampaignTemplateMessage" ADD CONSTRAINT "CampaignTemplateMessage_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "CampaignTemplate"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- a campaign's own text, one row per stage
CREATE TABLE "CampaignMessage" (
  "id" TEXT NOT NULL,
  "campaignId" TEXT NOT NULL,
  "stage" "CampaignStage" NOT NULL,
  "subject" TEXT,
  "body" TEXT NOT NULL,
  CONSTRAINT "CampaignMessage_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CampaignMessage_campaignId_stage_key" ON "CampaignMessage"("campaignId", "stage");

-- Campaign: stage/subject/body move out to CampaignMessage; gain template, number, dupe guard
ALTER TABLE "Campaign" DROP COLUMN "stage";
ALTER TABLE "Campaign" DROP COLUMN "subject";
ALTER TABLE "Campaign" DROP COLUMN "body";
ALTER TABLE "Campaign" ADD COLUMN "campaignNo" TEXT;
ALTER TABLE "Campaign" ADD COLUMN "templateId" TEXT;
ALTER TABLE "Campaign" ADD COLUMN "skipAlreadyCampaigned" BOOLEAN NOT NULL DEFAULT true;
DROP INDEX IF EXISTS "Campaign_tenantId_channel_stage_idx";
CREATE INDEX "Campaign_tenantId_channel_idx" ON "Campaign"("tenantId", "channel");
ALTER TABLE "Campaign" ADD CONSTRAINT "Campaign_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "CampaignTemplate"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CampaignMessage" ADD CONSTRAINT "CampaignMessage_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Recipient: one row per SPOC PER STAGE
ALTER TABLE "CampaignRecipient" ADD COLUMN "stage" "CampaignStage" NOT NULL DEFAULT 'FRESH';
ALTER TABLE "CampaignRecipient" ADD COLUMN "senderEmail" TEXT;
DROP INDEX IF EXISTS "CampaignRecipient_campaignId_spocId_key";
DROP INDEX IF EXISTS "CampaignRecipient_campaignId_status_idx";
CREATE UNIQUE INDEX "CampaignRecipient_campaignId_spocId_stage_key" ON "CampaignRecipient"("campaignId", "spocId", "stage");
CREATE INDEX "CampaignRecipient_campaignId_stage_status_idx" ON "CampaignRecipient"("campaignId", "stage", "status");
