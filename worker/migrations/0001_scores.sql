-- Leaderboards (worker/scores.ts). Applied by CI before each deploy: `wrangler d1 migrations apply`.

-- One best per (board, handle). Daily boards rank higher scores first (take-home cents); challenge
-- boards rank lower first (run milliseconds). Ties go to whoever set the score first.
CREATE TABLE scores (
  board TEXT NOT NULL,
  handle_key TEXT NOT NULL,  -- lowercased handle: "Cab Ace" and "cab ace" are one player
  handle TEXT NOT NULL,      -- as typed for the board
  score INTEGER NOT NULL,
  stats TEXT NOT NULL,       -- JSON { rides, earnings, clips, crashes, seconds }
  seed TEXT NOT NULL,
  v TEXT NOT NULL,
  session TEXT NOT NULL,
  at INTEGER NOT NULL,       -- ms since the epoch
  PRIMARY KEY (board, handle_key)
) WITHOUT ROWID;
CREATE INDEX scores_by_rank ON scores (board, score, at);

-- Every accepted submission, best or not: the hourly rate limit and the dashboard read it.
CREATE TABLE submissions (
  id INTEGER PRIMARY KEY,
  board TEXT NOT NULL,
  handle TEXT NOT NULL,
  score INTEGER NOT NULL,
  best INTEGER NOT NULL,
  session TEXT NOT NULL,
  ip TEXT NOT NULL,          -- salted SHA-256 prefix, never the address itself
  at INTEGER NOT NULL
);
CREATE INDEX submissions_by_ip ON submissions (ip, at);
CREATE INDEX submissions_by_session ON submissions (session, at);
CREATE INDEX submissions_by_at ON submissions (at);
