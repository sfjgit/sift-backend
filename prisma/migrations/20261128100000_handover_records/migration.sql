-- 28 Nov 2026 — handover records: every transfer of a person's work, item by item (reverse + exact history). EXPAND ONLY.
-- CreateEnum
CREATE TYPE "HandoverItemKind" AS ENUM ('CLIENT', 'SPOC', 'TASK');

-- CreateTable
CREATE TABLE "Handover" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "fromUserId" TEXT NOT NULL,
    "toUserId" TEXT NOT NULL,
    "byUserId" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Handover_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HandoverItem" (
    "id" TEXT NOT NULL,
    "handoverId" TEXT NOT NULL,
    "kind" "HandoverItemKind" NOT NULL,
    "refId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "receiverHadIt" BOOLEAN NOT NULL DEFAULT false,
    "viaKind" "HandoverItemKind",
    "viaRefId" TEXT,
    "reversedAt" TIMESTAMP(3),
    "reversedById" TEXT,

    CONSTRAINT "HandoverItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Handover_tenantId_fromUserId_idx" ON "Handover"("tenantId", "fromUserId");

-- CreateIndex
CREATE INDEX "Handover_toUserId_idx" ON "Handover"("toUserId");

-- CreateIndex
CREATE INDEX "HandoverItem_handoverId_idx" ON "HandoverItem"("handoverId");

-- CreateIndex
CREATE INDEX "HandoverItem_kind_refId_idx" ON "HandoverItem"("kind", "refId");

-- CreateIndex
CREATE INDEX "HandoverItem_clientId_idx" ON "HandoverItem"("clientId");

-- AddForeignKey
ALTER TABLE "HandoverItem" ADD CONSTRAINT "HandoverItem_handoverId_fkey" FOREIGN KEY ("handoverId") REFERENCES "Handover"("id") ON DELETE CASCADE ON UPDATE CASCADE;

