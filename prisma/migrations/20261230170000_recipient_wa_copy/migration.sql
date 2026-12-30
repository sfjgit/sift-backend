-- AlterTable
ALTER TABLE "CampaignRecipient" ADD COLUMN     "waCopyId" TEXT;

-- CreateIndex
CREATE INDEX "CampaignRecipient_waCopyId_idx" ON "CampaignRecipient"("waCopyId");
