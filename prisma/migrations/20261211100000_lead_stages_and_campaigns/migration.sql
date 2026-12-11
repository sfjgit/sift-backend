-- Lead qualification + campaigns (11 Dec 2026). Additive.
-- CASPA's MQL / SQL / Call Priority / WhatsApp layer as proper tables. n8n runs the sends;
-- the provider's webhooks move each recipient forward; we are the source of truth.

CREATE TYPE "LeadStage" AS ENUM ('NONE', 'MQL', 'SQL');
CREATE TYPE "CampaignChannel" AS ENUM ('EMAIL', 'WHATSAPP');
CREATE TYPE "CampaignStage" AS ENUM ('FRESH', 'FU1', 'FU2', 'FU3', 'FU4', 'FU5');
CREATE TYPE "CampaignStatus" AS ENUM ('DRAFT', 'SCHEDULED', 'RUNNING', 'PAUSED', 'DONE', 'CANCELLED');
CREATE TYPE "RecipientStatus" AS ENUM ('PENDING', 'QUEUED', 'SENT', 'DELIVERED', 'OPENED', 'CLICKED', 'REPLIED', 'BOUNCED', 'FAILED', 'UNSUBSCRIBED');
CREATE TYPE "MessageEventType" AS ENUM ('QUEUED', 'SENT', 'DELIVERED', 'OPENED', 'CLICKED', 'REPLIED', 'BOUNCED', 'FAILED', 'UNSUBSCRIBED', 'COMPLAINED');

-- lead fields on the SPOC
ALTER TABLE "ClientSpoc"
  ADD COLUMN "leadStage" "LeadStage" NOT NULL DEFAULT 'NONE',
  ADD COLUMN "leadStageAt" TIMESTAMP(3),
  ADD COLUMN "leadStageById" TEXT,
  ADD COLUMN "callPriority" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "callPriorityAt" TIMESTAMP(3);
ALTER TABLE "ClientSpoc"
  ADD CONSTRAINT "ClientSpoc_leadStageById_fkey" FOREIGN KEY ("leadStageById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "ClientSpoc_tenantId_leadStage_idx" ON "ClientSpoc"("tenantId", "leadStage");
CREATE INDEX "ClientSpoc_tenantId_callPriority_idx" ON "ClientSpoc"("tenantId", "callPriority");

-- Campaign
CREATE TABLE "Campaign" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "channel" "CampaignChannel" NOT NULL DEFAULT 'EMAIL',
  "stage" "CampaignStage" NOT NULL DEFAULT 'FRESH',
  "status" "CampaignStatus" NOT NULL DEFAULT 'DRAFT',
  "audience" JSONB NOT NULL,
  "subject" TEXT,
  "body" TEXT NOT NULL,
  "scheduledAt" TIMESTAMP(3),
  "dispatchedAt" TIMESTAMP(3),
  "dispatchedCount" INTEGER NOT NULL DEFAULT 0,
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Campaign_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Campaign_tenantId_status_idx" ON "Campaign"("tenantId", "status");
CREATE INDEX "Campaign_tenantId_channel_stage_idx" ON "Campaign"("tenantId", "channel", "stage");
ALTER TABLE "Campaign" ADD CONSTRAINT "Campaign_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Campaign" ADD CONSTRAINT "Campaign_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CampaignRecipient
CREATE TABLE "CampaignRecipient" (
  "id" TEXT NOT NULL,
  "campaignId" TEXT NOT NULL,
  "spocId" TEXT NOT NULL,
  "clientId" TEXT NOT NULL,
  "email" TEXT,
  "phone" TEXT,
  "status" "RecipientStatus" NOT NULL DEFAULT 'PENDING',
  "providerMessageId" TEXT,
  "queuedAt" TIMESTAMP(3),
  "sentAt" TIMESTAMP(3),
  "deliveredAt" TIMESTAMP(3),
  "openedAt" TIMESTAMP(3),
  "repliedAt" TIMESTAMP(3),
  "lastEventAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CampaignRecipient_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CampaignRecipient_campaignId_spocId_key" ON "CampaignRecipient"("campaignId", "spocId");
CREATE INDEX "CampaignRecipient_campaignId_status_idx" ON "CampaignRecipient"("campaignId", "status");
CREATE INDEX "CampaignRecipient_providerMessageId_idx" ON "CampaignRecipient"("providerMessageId");
CREATE INDEX "CampaignRecipient_spocId_idx" ON "CampaignRecipient"("spocId");
ALTER TABLE "CampaignRecipient" ADD CONSTRAINT "CampaignRecipient_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CampaignRecipient" ADD CONSTRAINT "CampaignRecipient_spocId_fkey" FOREIGN KEY ("spocId") REFERENCES "ClientSpoc"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- MessageEvent (the webhook trail)
CREATE TABLE "MessageEvent" (
  "id" TEXT NOT NULL,
  "recipientId" TEXT NOT NULL,
  "type" "MessageEventType" NOT NULL,
  "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "raw" JSONB,
  CONSTRAINT "MessageEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "MessageEvent_recipientId_at_idx" ON "MessageEvent"("recipientId", "at");
ALTER TABLE "MessageEvent" ADD CONSTRAINT "MessageEvent_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "CampaignRecipient"("id") ON DELETE CASCADE ON UPDATE CASCADE;
