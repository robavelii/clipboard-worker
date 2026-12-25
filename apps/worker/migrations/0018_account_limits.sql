-- Limits on what one account can store and ask for (decisions §63).
-- Additive only.

-- How much history a plan keeps: unpinned clips, and the bytes of their
-- envelopes. Past either, the oldest go. Pins are held to the same numbers,
-- counted on their own. NULL: no limit of the plan's own.
ALTER TABLE plans ADD COLUMN max_clips INTEGER;
ALTER TABLE plans ADD COLUMN clip_bytes INTEGER;
UPDATE plans SET max_clips = 5000, clip_bytes = 26214400 WHERE name = 'free';

-- Clips written since the account's history was last counted (history.ts).
ALTER TABLE users ADD COLUMN clips_since_trim INTEGER NOT NULL DEFAULT 0;

-- Deletion codes mailed in the current day.
ALTER TABLE deletion_codes ADD COLUMN day_start INTEGER NOT NULL DEFAULT 0;
ALTER TABLE deletion_codes ADD COLUMN sent_today INTEGER NOT NULL DEFAULT 0;
