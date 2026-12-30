-- CreateEnum
CREATE TYPE "OutreachTrack" AS ENUM ('SKILLING', 'PLACEMENT');

-- AlterTable
ALTER TABLE "Campaign" ADD COLUMN     "attachmentPath" TEXT,
ADD COLUMN     "outreachTrack" "OutreachTrack";

