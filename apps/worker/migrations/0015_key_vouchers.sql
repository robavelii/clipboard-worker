-- Vouchers for public keys (decisions §56). Additive only: nullable columns
-- the running Worker never reads.
--
-- A voucher ("m1." and a MAC, see packages/crypto/src/voucher.ts) shows other
-- devices that a public key was published by something holding the current
-- vault key. The server stores it and cannot make or check one. NULL until
-- the device, or whoever sets the recovery key, publishes it.
ALTER TABLE devices ADD COLUMN key_voucher TEXT;
ALTER TABLE users ADD COLUMN recovery_voucher TEXT;
