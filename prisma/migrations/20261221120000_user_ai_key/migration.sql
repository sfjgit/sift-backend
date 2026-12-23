-- CreateTable
CREATE TABLE "UserAiKey" (
    "userId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "keySealed" TEXT NOT NULL,
    "masked" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserAiKey_pkey" PRIMARY KEY ("userId")
);

