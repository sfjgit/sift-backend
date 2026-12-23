-- CreateTable
CREATE TABLE "CampaignApproval" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "serviceLine" TEXT NOT NULL DEFAULT 'CSR',
    "category" TEXT,
    "createdById" TEXT NOT NULL,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "oneLevel" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "spocCount" INTEGER NOT NULL DEFAULT 0,
    "l1UserId" TEXT,
    "l1Status" TEXT NOT NULL DEFAULT '',
    "l1At" TIMESTAMP(3),
    "l1Note" TEXT,
    "l2Status" TEXT NOT NULL DEFAULT '',
    "l2At" TIMESTAMP(3),
    "l3UserId" TEXT,
    "l3Status" TEXT NOT NULL DEFAULT '',
    "l3At" TIMESTAMP(3),
    "l3Note" TEXT,
    "l4UserId" TEXT,
    "l4Status" TEXT NOT NULL DEFAULT '',
    "l4At" TIMESTAMP(3),
    "l4Note" TEXT,
    "legacyCaspaId" INTEGER,
    "imported" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CampaignApproval_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CampaignApprovalSpoc" (
    "id" TEXT NOT NULL,
    "approvalId" TEXT NOT NULL,
    "spocId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CampaignApprovalSpoc_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CampaignApprovalDecision" (
    "id" TEXT NOT NULL,
    "approvalId" TEXT NOT NULL,
    "level" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "userId" TEXT,
    "userName" TEXT NOT NULL,
    "comment" TEXT NOT NULL,
    "spocIds" TEXT[],
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CampaignApprovalDecision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CampaignApprovalChain" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "creatorId" TEXT,
    "l1UserId" TEXT,
    "l4UserId" TEXT NOT NULL,

    CONSTRAINT "CampaignApprovalChain_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CampaignApprovalLine" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "serviceLine" TEXT NOT NULL,
    "l3UserId" TEXT,
    "salesLevel" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "CampaignApprovalLine_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CampaignApproval_campaignId_key" ON "CampaignApproval"("campaignId");

-- CreateIndex
CREATE UNIQUE INDEX "CampaignApproval_legacyCaspaId_key" ON "CampaignApproval"("legacyCaspaId");

-- CreateIndex
CREATE INDEX "CampaignApproval_tenantId_status_idx" ON "CampaignApproval"("tenantId", "status");

-- CreateIndex
CREATE INDEX "CampaignApprovalSpoc_approvalId_status_idx" ON "CampaignApprovalSpoc"("approvalId", "status");

-- CreateIndex
CREATE INDEX "CampaignApprovalSpoc_spocId_idx" ON "CampaignApprovalSpoc"("spocId");

-- CreateIndex
CREATE UNIQUE INDEX "CampaignApprovalSpoc_approvalId_spocId_key" ON "CampaignApprovalSpoc"("approvalId", "spocId");

-- CreateIndex
CREATE INDEX "CampaignApprovalDecision_approvalId_idx" ON "CampaignApprovalDecision"("approvalId");

-- CreateIndex
CREATE INDEX "CampaignApprovalDecision_userId_idx" ON "CampaignApprovalDecision"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "CampaignApprovalChain_tenantId_creatorId_key" ON "CampaignApprovalChain"("tenantId", "creatorId");

-- CreateIndex
CREATE UNIQUE INDEX "CampaignApprovalLine_tenantId_serviceLine_key" ON "CampaignApprovalLine"("tenantId", "serviceLine");

-- AddForeignKey
ALTER TABLE "CampaignApproval" ADD CONSTRAINT "CampaignApproval_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CampaignApprovalSpoc" ADD CONSTRAINT "CampaignApprovalSpoc_approvalId_fkey" FOREIGN KEY ("approvalId") REFERENCES "CampaignApproval"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CampaignApprovalSpoc" ADD CONSTRAINT "CampaignApprovalSpoc_spocId_fkey" FOREIGN KEY ("spocId") REFERENCES "ClientSpoc"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CampaignApprovalDecision" ADD CONSTRAINT "CampaignApprovalDecision_approvalId_fkey" FOREIGN KEY ("approvalId") REFERENCES "CampaignApproval"("id") ON DELETE CASCADE ON UPDATE CASCADE;
