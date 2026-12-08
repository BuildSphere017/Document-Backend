-- 03_ai_feedback.sql — adds the AI_FEEDBACK activity type used by the
-- 👍 / 👎 buttons under AI answers (POST /api/ai/feedback).
-- Safe to run more than once. Run in the Supabase SQL Editor, then deploy.
-- Until it is run, feedback is silently not stored (nothing else breaks).

ALTER TYPE "ActivityAction" ADD VALUE IF NOT EXISTS 'AI_FEEDBACK';
