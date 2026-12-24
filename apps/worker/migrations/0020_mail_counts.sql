-- Codes mailed to each address in the current day (decisions §63). The key is
-- an HMAC of the address: the count outlives the code, the address must not.
CREATE TABLE mail_counts (
  recipient TEXT PRIMARY KEY,
  day_start INTEGER NOT NULL,
  sent      INTEGER NOT NULL
);
