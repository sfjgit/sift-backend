-- CreateTable
CREATE TABLE "WaCampaignApproval" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "createdById" TEXT NOT NULL,
    "scheduledAt" TIMESTAMP(3) NOT NULL,
    "spocCount" INTEGER NOT NULL DEFAULT 0,
    "l1UserId" TEXT,
    "l1Status" TEXT NOT NULL DEFAULT '',
    "l1At" TIMESTAMP(3),
    "l1Note" TEXT,
    "l2UserId" TEXT,
    "l2Status" TEXT NOT NULL DEFAULT '',
    "l2At" TIMESTAMP(3),
    "l2Note" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaCampaignApproval_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaCampaignApprovalSpoc" (
    "id" TEXT NOT NULL,
    "approvalId" TEXT NOT NULL,
    "spocId" TEXT NOT NULL,
    "mobile" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaCampaignApprovalSpoc_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WaCampaignApproval_campaignId_key" ON "WaCampaignApproval"("campaignId");

-- CreateIndex
CREATE INDEX "WaCampaignApproval_tenantId_status_idx" ON "WaCampaignApproval"("tenantId", "status");

-- CreateIndex
CREATE INDEX "WaCampaignApproval_createdById_idx" ON "WaCampaignApproval"("createdById");

-- CreateIndex
CREATE INDEX "WaCampaignApproval_l1UserId_idx" ON "WaCampaignApproval"("l1UserId");

-- CreateIndex
CREATE INDEX "WaCampaignApproval_l2UserId_idx" ON "WaCampaignApproval"("l2UserId");

-- CreateIndex
CREATE INDEX "WaCampaignApprovalSpoc_approvalId_status_idx" ON "WaCampaignApprovalSpoc"("approvalId", "status");

-- CreateIndex
CREATE INDEX "WaCampaignApprovalSpoc_spocId_idx" ON "WaCampaignApprovalSpoc"("spocId");

-- CreateIndex
CREATE UNIQUE INDEX "WaCampaignApprovalSpoc_approvalId_spocId_key" ON "WaCampaignApprovalSpoc"("approvalId", "spocId");

-- AddForeignKey
ALTER TABLE "WaCampaignApproval" ADD CONSTRAINT "WaCampaignApproval_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaCampaignApprovalSpoc" ADD CONSTRAINT "WaCampaignApprovalSpoc_approvalId_fkey" FOREIGN KEY ("approvalId") REFERENCES "WaCampaignApproval"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaCampaignApprovalSpoc" ADD CONSTRAINT "WaCampaignApprovalSpoc_spocId_fkey" FOREIGN KEY ("spocId") REFERENCES "ClientSpoc"("id") ON DELETE CASCADE ON UPDATE CASCADE;

