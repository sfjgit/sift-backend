-- CreateEnum
CREATE TYPE "ReplyAnswerStatus" AS ENUM ('OPEN', 'QUEUED', 'SENT', 'FAILED', 'ANSWERED', 'NO_REPLY');

-- CreateTable
CREATE TABLE "ReplyAnswer" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "status" "ReplyAnswerStatus" NOT NULL DEFAULT 'OPEN',
    "draft" TEXT,
    "aiDrafted" BOOLEAN NOT NULL DEFAULT false,
    "draftedAt" TIMESTAMP(3),
    "sentText" TEXT,
    "queuedAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "providerMessageId" TEXT,
    "error" TEXT,
    "handledById" TEXT,
    "handledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReplyAnswer_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ReplyAnswer_eventId_key" ON "ReplyAnswer"("eventId");

-- CreateIndex
CREATE INDEX "ReplyAnswer_tenantId_status_idx" ON "ReplyAnswer"("tenantId", "status");

-- CreateIndex
CREATE INDEX "ReplyAnswer_recipientId_idx" ON "ReplyAnswer"("recipientId");

-- AddForeignKey
ALTER TABLE "ReplyAnswer" ADD CONSTRAINT "ReplyAnswer_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReplyAnswer" ADD CONSTRAINT "ReplyAnswer_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "MessageEvent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReplyAnswer" ADD CONSTRAINT "ReplyAnswer_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "CampaignRecipient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReplyAnswer" ADD CONSTRAINT "ReplyAnswer_handledById_fkey" FOREIGN KEY ("handledById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

