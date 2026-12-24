-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'NOTICE';

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN     "priority" BOOLEAN NOT NULL DEFAULT false;

