-- CreateTable
CREATE TABLE "PersonalTemplate" (
    "id" TEXT NOT NULL,
    "spocId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "model" TEXT,
    "angle" TEXT,
    "flags" TEXT[],
    "auto" BOOLEAN NOT NULL DEFAULT false,
    "stages" JSONB NOT NULL,
    "firstSubject" TEXT,
    "costUsd" DECIMAL(10,4) NOT NULL DEFAULT 0,
    "createdById" TEXT,
    "legacyCaspaId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PersonalTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PersonalTemplateBackup" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "templateId" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "backedUpAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "backedUpById" TEXT,

    CONSTRAINT "PersonalTemplateBackup_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PersonalTemplate_legacyCaspaId_key" ON "PersonalTemplate"("legacyCaspaId");

-- CreateIndex
CREATE INDEX "PersonalTemplate_updatedAt_idx" ON "PersonalTemplate"("updatedAt");

-- CreateIndex
CREATE INDEX "PersonalTemplate_createdById_idx" ON "PersonalTemplate"("createdById");

-- CreateIndex
CREATE INDEX "PersonalTemplate_clientId_idx" ON "PersonalTemplate"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX "PersonalTemplate_spocId_category_key" ON "PersonalTemplate"("spocId", "category");

-- CreateIndex
CREATE INDEX "PersonalTemplateBackup_tenantId_backedUpAt_idx" ON "PersonalTemplateBackup"("tenantId", "backedUpAt");

-- AddForeignKey
ALTER TABLE "PersonalTemplate" ADD CONSTRAINT "PersonalTemplate_spocId_fkey" FOREIGN KEY ("spocId") REFERENCES "ClientSpoc"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PersonalTemplate" ADD CONSTRAINT "PersonalTemplate_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PersonalTemplate" ADD CONSTRAINT "PersonalTemplate_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

