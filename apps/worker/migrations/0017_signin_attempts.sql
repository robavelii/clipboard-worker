-- Sign-in guesses, counted per address and whether or not it has an account
-- (decisions §62). Both columns are SHA-256, so this is not a list of the
-- addresses people tried. Rows older than the window are purged hourly.
CREATE TABLE signin_attempts (
  email_hash    TEXT NOT NULL,
  -- Where the guesses came from; '' for the count over everywhere.
  source_hash   TEXT NOT NULL,
  attempts      INTEGER NOT NULL,
  window_start  INTEGER NOT NULL,
  PRIMARY KEY (email_hash, source_hash)
);
CREATE INDEX idx_signin_attempts_window ON signin_attempts(window_start);

-- users.signin_failures and users.signin_window are no longer used. They stay
-- for now, so the Worker being replaced can still sign people in.
