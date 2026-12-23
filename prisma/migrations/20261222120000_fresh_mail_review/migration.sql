-- BG21: fresh-mail review per recipient (CASPA tbl_campaign_log.fm_review_status / fm_reviewed_by / fm_reviewed_at)
ALTER TABLE "CampaignRecipient" ADD COLUMN "fmReviewStatus" TEXT;
ALTER TABLE "CampaignRecipient" ADD COLUMN "fmReviewedById" TEXT;
ALTER TABLE "CampaignRecipient" ADD COLUMN "fmReviewedAt" TIMESTAMP(3);
