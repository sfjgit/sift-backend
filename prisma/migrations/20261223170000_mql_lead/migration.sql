-- D8 / BG23 / BG24: CASPA tbl_b2g_mql (MQL leads with their PDF, received date, assignee)
-- CreateTable
CREATE TABLE "MqlLead" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "legacyCaspaId" INTEGER,
    "spocId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "receivedOn" DATE NOT NULL,
    "assignedToId" TEXT,
    "fileKey" TEXT,
    "fileName" TEXT,
    "legacyFileUrl" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MqlLead_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MqlLead_tenantId_receivedOn_idx" ON "MqlLead"("tenantId", "receivedOn");

-- CreateIndex
CREATE INDEX "MqlLead_assignedToId_idx" ON "MqlLead"("assignedToId");

-- CreateIndex
CREATE INDEX "MqlLead_spocId_idx" ON "MqlLead"("spocId");

-- CreateIndex
CREATE UNIQUE INDEX "MqlLead_tenantId_legacyCaspaId_key" ON "MqlLead"("tenantId", "legacyCaspaId");

-- AddForeignKey
ALTER TABLE "MqlLead" ADD CONSTRAINT "MqlLead_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MqlLead" ADD CONSTRAINT "MqlLead_spocId_fkey" FOREIGN KEY ("spocId") REFERENCES "ClientSpoc"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MqlLead" ADD CONSTRAINT "MqlLead_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MqlLead" ADD CONSTRAINT "MqlLead_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MqlLead" ADD CONSTRAINT "MqlLead_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

