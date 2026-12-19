-- CASPA id_upload filter: one person's uploaded client / SPOC id list, kept for a day
CREATE TABLE "SpocIdList" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "clientIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "spocIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SpocIdList_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SpocIdList_userId_idx" ON "SpocIdList"("userId");
