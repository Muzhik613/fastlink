-- FastLink Relay — desk pairing (migration v14). Contract: docs/DESK-PAIRING.md.
-- Apply with: wrangler d1 migrations apply fastlink-relay --local   (and --remote at deploy time)
--
-- One row per CLAIMED desk token (src/desk.js). The row is inserted by POST /pair/desk/claim;
-- the nonce primary key makes the claim single-use (a second claim conflicts → 409).
-- GET /pair/desk/<nonce>/agent hands out the desk's agent token once, within 15 min of the
-- claim (agent_collected_at flips NULL → ts atomically).
-- The desk's relay account is users.user_id = 'desk:<deskId>'.
-- Timestamps are epoch MILLISECONDS (Date.now()).

CREATE TABLE desk_pair_nonces (
  nonce              TEXT PRIMARY KEY,     -- the token's nonce (b64u, ≥22 chars)
  desk_id            TEXT NOT NULL,
  name               TEXT NOT NULL,        -- browser name the claim created
  claimed_at         INTEGER NOT NULL,
  agent_collected_at INTEGER                -- NULL until the engine collected the agent token
);
CREATE INDEX idx_desk_pair_nonces_claimed ON desk_pair_nonces(claimed_at);
