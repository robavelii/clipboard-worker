-- A linked device is made when it collects its approval, not when it is
-- approved (decisions §61), so no token waits here any more.
--
-- Approvals waiting right now were made the old way. They live ten minutes at
-- most; they are dropped with the devices they made, and linked again.
UPDATE devices SET revoked_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE revoked_at IS NULL
   AND id IN (SELECT device_id FROM link_requests WHERE device_id IS NOT NULL);
DELETE FROM link_requests WHERE approved_at IS NOT NULL;

ALTER TABLE link_requests DROP COLUMN device_token;
ALTER TABLE link_requests DROP COLUMN device_id;

-- The device that approved, whose account the new one joins, and the epoch of
-- the vault key it sealed. An approval stands only while both still hold.
ALTER TABLE link_requests ADD COLUMN approved_by TEXT;
ALTER TABLE link_requests ADD COLUMN approved_epoch INTEGER;
