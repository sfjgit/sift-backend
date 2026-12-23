-- CreateTable
CREATE TABLE "PreMqlEntry" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "legacyCaspaId" INTEGER,
    "spocId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "remarks" TEXT,
    "spocById" TEXT,
    "createdById" TEXT NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "deletedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PreMqlEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PreMqlEntry_tenantId_deletedAt_receivedAt_idx" ON "PreMqlEntry"("tenantId", "deletedAt", "receivedAt");

-- CreateIndex
CREATE INDEX "PreMqlEntry_spocId_idx" ON "PreMqlEntry"("spocId");

-- CreateIndex
CREATE UNIQUE INDEX "PreMqlEntry_tenantId_legacyCaspaId_key" ON "PreMqlEntry"("tenantId", "legacyCaspaId");

-- AddForeignKey
ALTER TABLE "PreMqlEntry" ADD CONSTRAINT "PreMqlEntry_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PreMqlEntry" ADD CONSTRAINT "PreMqlEntry_spocId_fkey" FOREIGN KEY ("spocId") REFERENCES "ClientSpoc"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PreMqlEntry" ADD CONSTRAINT "PreMqlEntry_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PreMqlEntry" ADD CONSTRAINT "PreMqlEntry_spocById_fkey" FOREIGN KEY ("spocById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PreMqlEntry" ADD CONSTRAINT "PreMqlEntry_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PreMqlEntry" ADD CONSTRAINT "PreMqlEntry_deletedById_fkey" FOREIGN KEY ("deletedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

