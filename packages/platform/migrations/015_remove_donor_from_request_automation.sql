-- Remove legacy donorFromRequest automation created before 2026-12-09.
-- The date cutoff ensures any future automation with the same key is preserved.
DELETE FROM definition
WHERE kind = 'automation'
  AND key = 'donorFromRequest'
  AND created_at < '2026-12-09'::timestamptz;
