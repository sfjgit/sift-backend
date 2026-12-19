-- CASPA tbl_calendly_meetings: Calendly bookings, matched to SPOCs by mobile
CREATE TABLE "CalendlyBooking" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "legacyCaspaId" INTEGER,
    "phoneLast10" TEXT NOT NULL,
    "inviteeName" TEXT,
    "inviteeEmail" TEXT,
    "eventName" TEXT,
    "eventStatus" TEXT,
    "startTime" TIMESTAMP(3),
    "endTime" TIMESTAMP(3),
    "bookedAt" TIMESTAMP(3),
    "joinUrl" TEXT,
    "cancelReason" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CalendlyBooking_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CalendlyBooking_tenantId_legacyCaspaId_key" ON "CalendlyBooking"("tenantId", "legacyCaspaId");
CREATE INDEX "CalendlyBooking_phoneLast10_idx" ON "CalendlyBooking"("phoneLast10");
