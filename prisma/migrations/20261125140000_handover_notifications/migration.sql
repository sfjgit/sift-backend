-- 25 Nov 2026 — handovers: a person leaves with work on them → their lead / manager / admins are told;
-- the person who receives the work is told. EXPAND ONLY (enum values added).
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'HANDOVER_NEEDED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'HANDOVER_DONE';
ALTER TYPE "NotificationReferenceType" ADD VALUE IF NOT EXISTS 'USER';
