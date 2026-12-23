-- Pre-MQL joins the lead funnel (14 Dec review): NONE → PRE_MQL → MQL → SQL.
-- Additive and idempotent. ADD VALUE cannot be used in the same migration that references it,
-- and this migration only declares it, so it is safe inside Prisma's transaction.
ALTER TYPE "LeadStage" ADD VALUE IF NOT EXISTS 'PRE_MQL' BEFORE 'MQL';
