-- CreateTable
CREATE TABLE "AutoCampaignConfig" (
    "tenantId" TEXT NOT NULL,
    "categories" TEXT[],
    "salesUserIds" TEXT[],
    "perSales" INTEGER NOT NULL DEFAULT 10,
    "totalCap" INTEGER NOT NULL DEFAULT 0,
    "perClient" INTEGER NOT NULL DEFAULT 2,
    "model" TEXT NOT NULL DEFAULT 'claude-haiku-5-5',
    "autopilot" BOOLEAN NOT NULL DEFAULT false,
    "autopilotAt" TEXT NOT NULL DEFAULT '10:00',
    "autopilotBy" TEXT,
    "lastPilotDay" TEXT,
    "lastPilotNote" TEXT,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AutoCampaignConfig_pkey" PRIMARY KEY ("tenantId")
);

