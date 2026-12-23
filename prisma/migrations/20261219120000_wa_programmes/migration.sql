-- AlterTable
ALTER TABLE "Campaign" ADD COLUMN     "waProgrammeId" TEXT,
ADD COLUMN     "waTemplateId" TEXT;

-- CreateTable
CREATE TABLE "WaProgramme" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "legacyCaspaId" INTEGER,
    "name" TEXT NOT NULL,
    "serviceLine" TEXT,
    "recordType" TEXT,
    "category" TEXT,
    "summary" TEXT,
    "bookingUrl" TEXT,
    "imageUrl" TEXT,
    "occasion" TEXT,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "isCurrent" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaProgramme_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaTemplate" (
    "id" TEXT NOT NULL,
    "programmeId" TEXT NOT NULL,
    "legacyCaspaId" INTEGER,
    "versionCode" TEXT,
    "audienceLabel" TEXT,
    "roleKeywords" TEXT,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "headerType" TEXT,
    "bodyText" TEXT NOT NULL,
    "footerText" TEXT,
    "buttons" JSONB,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaTemplateCopy" (
    "id" TEXT NOT NULL,
    "templateId" TEXT NOT NULL,
    "legacyCaspaId" INTEGER,
    "provider" TEXT NOT NULL,
    "templateName" TEXT NOT NULL,
    "capacity" INTEGER NOT NULL DEFAULT 0,
    "used" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL,
    "approvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaTemplateCopy_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WaProgramme_tenantId_status_isCurrent_idx" ON "WaProgramme"("tenantId", "status", "isCurrent");

-- CreateIndex
CREATE UNIQUE INDEX "WaProgramme_tenantId_legacyCaspaId_key" ON "WaProgramme"("tenantId", "legacyCaspaId");

-- CreateIndex
CREATE UNIQUE INDEX "WaTemplate_legacyCaspaId_key" ON "WaTemplate"("legacyCaspaId");

-- CreateIndex
CREATE INDEX "WaTemplate_programmeId_status_idx" ON "WaTemplate"("programmeId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "WaTemplateCopy_legacyCaspaId_key" ON "WaTemplateCopy"("legacyCaspaId");

-- CreateIndex
CREATE INDEX "WaTemplateCopy_templateId_status_idx" ON "WaTemplateCopy"("templateId", "status");

-- AddForeignKey
ALTER TABLE "Campaign" ADD CONSTRAINT "Campaign_waProgrammeId_fkey" FOREIGN KEY ("waProgrammeId") REFERENCES "WaProgramme"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Campaign" ADD CONSTRAINT "Campaign_waTemplateId_fkey" FOREIGN KEY ("waTemplateId") REFERENCES "WaTemplate"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaProgramme" ADD CONSTRAINT "WaProgramme_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaTemplate" ADD CONSTRAINT "WaTemplate_programmeId_fkey" FOREIGN KEY ("programmeId") REFERENCES "WaProgramme"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaTemplateCopy" ADD CONSTRAINT "WaTemplateCopy_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "WaTemplate"("id") ON DELETE CASCADE ON UPDATE CASCADE;

