-- Call history becomes a table (16 Dec 2026).
--
-- CASPA stored a SPOC's call history as JSON text in tbl_spoc_list.s_call_history,
-- parsed in five separate places by near-identical closures, each with a triple
-- fallback (json_decode -> json_decode(html_entity_decode(..)) -> "treat the whole
-- raw string as one comment") plus a regex turning "User #4399" back into a name.
--
-- Its two companion blobs are already modelled properly here:
--   s_comment -> ClientNote      (already exists)
--   s_tasks   -> WorkTask        (already exists)
-- s_call_history was the only one still missing. This migration adds it.
--
-- ClientSpoc also gains the current-call-outcome columns. CASPA kept the same
-- denormalisation (tbl_spoc_list.call_status next to the history blob) so the
-- roster can filter "worked / not worked" and sort without joining history.
--
-- Additive only: no column is dropped and no existing row is modified.

-- The 15 outcomes CASPA validated server-side in b2ispoc_callStatuses().
CREATE TYPE "CallStatus" AS ENUM (
  'NO_ANSWER', 'BUSY', 'SWITCHED_OFF', 'WRONG_NUMBER', 'NUMBER_NOT_AVAILABLE',
  'CONNECTED_NOT_RELEVANT', 'CONNECTED_ASK_TO_CALL_LATER', 'CONNECTED_INTERESTED',
  'CONNECTED_MEETING_REQUESTED', 'MEETING_FIXED', 'EMAIL_PROPOSAL_REQUESTED',
  'FOLLOW_UP_REQUIRED', 'NOT_INTERESTED', 'REFERRED_TO_ANOTHER_SPOC',
  'DATA_CORRECTION_REQUIRED'
);

CREATE TYPE "CallEventSource" AS ENUM ('MANUAL', 'CALL_PRIORITY', 'IMPORT', 'API');

-- latest outcome, denormalised onto the SPOC for the roster grid
ALTER TABLE "ClientSpoc"
  ADD COLUMN "callStatus"     "CallStatus",
  ADD COLUMN "callStatusAt"   TIMESTAMP(3),
  ADD COLUMN "callStatusById" TEXT,
  ADD COLUMN "lastCallAt"     TIMESTAMP(3);

CREATE INDEX "ClientSpoc_tenantId_callStatus_idx" ON "ClientSpoc"("tenantId", "callStatus");

ALTER TABLE "ClientSpoc" ADD CONSTRAINT "ClientSpoc_callStatusById_fkey"
  FOREIGN KEY ("callStatusById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- one row per logged call
CREATE TABLE "SpocCallEvent" (
    "id"             TEXT NOT NULL,
    "tenantId"       TEXT NOT NULL,
    "spocId"         TEXT NOT NULL,
    "clientId"       TEXT NOT NULL,
    "status"         "CallStatus" NOT NULL,
    "prevStatus"     "CallStatus",
    "remarks"        TEXT,
    "followUpAt"     TIMESTAMP(3),
    "followUpTaskId" TEXT,
    "source"         "CallEventSource" NOT NULL DEFAULT 'MANUAL',
    "calledById"     TEXT NOT NULL,
    "occurredAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SpocCallEvent_pkey" PRIMARY KEY ("id")
);

-- a WorkTask can back at most one call follow-up
CREATE UNIQUE INDEX "SpocCallEvent_followUpTaskId_key"            ON "SpocCallEvent"("followUpTaskId");
CREATE INDEX "SpocCallEvent_spocId_occurredAt_idx"                ON "SpocCallEvent"("spocId", "occurredAt");
CREATE INDEX "SpocCallEvent_clientId_occurredAt_idx"              ON "SpocCallEvent"("clientId", "occurredAt");
CREATE INDEX "SpocCallEvent_tenantId_status_idx"                  ON "SpocCallEvent"("tenantId", "status");
CREATE INDEX "SpocCallEvent_tenantId_calledById_occurredAt_idx"   ON "SpocCallEvent"("tenantId", "calledById", "occurredAt");
CREATE INDEX "SpocCallEvent_tenantId_followUpAt_idx"              ON "SpocCallEvent"("tenantId", "followUpAt");

ALTER TABLE "SpocCallEvent" ADD CONSTRAINT "SpocCallEvent_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SpocCallEvent" ADD CONSTRAINT "SpocCallEvent_spocId_fkey"
  FOREIGN KEY ("spocId") REFERENCES "ClientSpoc"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SpocCallEvent" ADD CONSTRAINT "SpocCallEvent_clientId_fkey"
  FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SpocCallEvent" ADD CONSTRAINT "SpocCallEvent_followUpTaskId_fkey"
  FOREIGN KEY ("followUpTaskId") REFERENCES "WorkTask"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "SpocCallEvent" ADD CONSTRAINT "SpocCallEvent_calledById_fkey"
  FOREIGN KEY ("calledById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
