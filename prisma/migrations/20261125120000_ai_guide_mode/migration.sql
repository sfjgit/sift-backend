-- 25 Nov 2026 — the in-app guide (Disha): its own AI usage mode, so it has its own day / week / month
-- limits and shows apart on the AI usage page. EXPAND ONLY (enum values added).
ALTER TYPE "AiMode" ADD VALUE IF NOT EXISTS 'GUIDE';
ALTER TYPE "AiUsageMode" ADD VALUE IF NOT EXISTS 'GUIDE';
