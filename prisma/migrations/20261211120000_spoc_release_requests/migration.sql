-- SPOC release / takeover requests (11 Dec 2026) — CASPA approve_spocs.php.
CREATE TYPE "SpocReleaseKind" AS ENUM ('RELEASE', 'TAKEOVER');
CREATE TYPE "SpocReleaseStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

CREATE TABLE "SpocReleaseRequest" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "spocId" TEXT NOT NULL,
  "kind" "SpocReleaseKind" NOT NULL,
  "requestedById" TEXT NOT NULL,
  "currentOwnerId" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "status" "SpocReleaseStatus" NOT NULL DEFAULT 'PENDING',
  "decidedById" TEXT,
  "decidedAt" TIMESTAMP(3),
  "decisionNote" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SpocReleaseRequest_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SpocReleaseRequest_tenantId_status_idx" ON "SpocReleaseRequest"("tenantId", "status");
CREATE INDEX "SpocReleaseRequest_spocId_idx" ON "SpocReleaseRequest"("spocId");
CREATE INDEX "SpocReleaseRequest_requestedById_idx" ON "SpocReleaseRequest"("requestedById");
CREATE INDEX "SpocReleaseRequest_currentOwnerId_status_idx" ON "SpocReleaseRequest"("currentOwnerId", "status");
ALTER TABLE "SpocReleaseRequest" ADD CONSTRAINT "SpocReleaseRequest_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SpocReleaseRequest" ADD CONSTRAINT "SpocReleaseRequest_spocId_fkey" FOREIGN KEY ("spocId") REFERENCES "ClientSpoc"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SpocReleaseRequest" ADD CONSTRAINT "SpocReleaseRequest_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SpocReleaseRequest" ADD CONSTRAINT "SpocReleaseRequest_currentOwnerId_fkey" FOREIGN KEY ("currentOwnerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SpocReleaseRequest" ADD CONSTRAINT "SpocReleaseRequest_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
