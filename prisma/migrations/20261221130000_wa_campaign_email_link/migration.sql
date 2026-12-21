-- AlterTable
ALTER TABLE "WaCampaignApproval" ADD COLUMN     "emailCampaignId" TEXT;

-- CreateIndex
CREATE INDEX "WaCampaignApproval_emailCampaignId_idx" ON "WaCampaignApproval"("emailCampaignId");

