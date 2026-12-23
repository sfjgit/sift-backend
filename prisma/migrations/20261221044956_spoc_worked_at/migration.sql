-- AlterTable
ALTER TABLE "ClientSpoc" ADD COLUMN     "workedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "ClientSpoc_workedAt_idx" ON "ClientSpoc"("workedAt");
