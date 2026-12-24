-- CASPA usertype 35 ("Associate") scope + the "service line was blank in CASPA" marker
ALTER TYPE "PermissionScope" ADD VALUE IF NOT EXISTS 'ASSIGNED_CLIENTS';
ALTER TABLE "ClientSpoc" ADD COLUMN IF NOT EXISTS "slDefaulted" BOOLEAN NOT NULL DEFAULT false;
