-- BG16 / BG17 / BG18: a business unit with its own approval chain (CASPA $B2G_APPR_*)
ALTER TABLE "CampaignApproval" ADD COLUMN "businessUnit" TEXT;
ALTER TABLE "CampaignApproval" ADD COLUMN "l2UserId" TEXT;
ALTER TABLE "CampaignApproval" ADD COLUMN "l2Note" TEXT;

CREATE TABLE "CampaignApprovalBuRule" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "businessUnit" TEXT NOT NULL,
    "peers" JSONB NOT NULL DEFAULT '{}',
    "l2UserId" TEXT,
    "l3UserId" TEXT,
    "l4UserId" TEXT,
    "creatorIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "escalateMinutes" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "CampaignApprovalBuRule_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CampaignApprovalBuRule_tenantId_businessUnit_key" ON "CampaignApprovalBuRule"("tenantId", "businessUnit");
