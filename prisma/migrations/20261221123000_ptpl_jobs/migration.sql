-- CreateTable
CREATE TABLE "PtplJob" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "spocId" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'CSR',
    "model" TEXT NOT NULL,
    "allowMissing" BOOLEAN NOT NULL DEFAULT false,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "status" TEXT NOT NULL DEFAULT 'queued',
    "why" TEXT,
    "costUsd" DECIMAL(10,4) NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "PtplJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PtplJob_status_createdAt_idx" ON "PtplJob"("status", "createdAt");

-- CreateIndex
CREATE INDEX "PtplJob_tenantId_userId_status_idx" ON "PtplJob"("tenantId", "userId", "status");

-- CreateIndex
CREATE INDEX "PtplJob_spocId_idx" ON "PtplJob"("spocId");

