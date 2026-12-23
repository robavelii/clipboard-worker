-- Which KDF an account's passphrase goes through (decisions §66). NULL is
-- PBKDF2, which every account from before this uses. Additive only.
ALTER TABLE users ADD COLUMN kdf TEXT;
