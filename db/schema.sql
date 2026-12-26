-- The permanent history archive in Cloudflare D1 (docs/DATA.md "D1 archive", docs/briefs/SQL-plan.md part 1).
-- Market data only, plain so SQL can read it: the rows history.json already holds. Never an owner field, a wallet
-- or a key. Versioned migrations: each "-- migration: N" block runs once, in order (lib/d1.mjs migrate, recorded in
-- schema_migrations). Never edit a block that has run: add the next one. Statements end with ";" at a line's end.
-- Nothing is ever overwritten (lib/d1.mjs): a row changes only from a worse source to a better one, or a null gains a
-- value. Missing is null, never 0. pool_day.valued also takes 2 since 26 Dec 2026 (no migration: the same column): the day's
-- settled close, frozen; 1 is a close that could still change when written (lib/d1.mjs valuedFrom). Times: *_at are unix seconds; day_utc is 'YYYY-MM-DD'; hour is the UTC hour's
-- start in hours since 1970 (seconds / 3600). Tables are WITHOUT ROWID: no second index, one row written a row.

-- migration: 1
CREATE TABLE IF NOT EXISTS pools (
  pool_key INTEGER PRIMARY KEY,   -- a short key for pool_hour (hours are about 24 times the day rows)
  pool_id TEXT NOT NULL UNIQUE,   -- v3 pool address or v4 pool id, lowercase hex (history.json's key)
  chain TEXT,                     -- 'ethereum' | 'base'
  dex TEXT,                       -- 'uniswap' | 'pancakeswap'
  version INTEGER,                -- 3 | 4
  fee_tier REAL,                  -- fraction, e.g. 0.003 (a v4 dynamic-fee pool: its fee when first written)
  token0 TEXT, token1 TEXT,       -- token addresses, lowercase
  symbol0 TEXT, symbol1 TEXT,
  created_at INTEGER,             -- the pool's creation, unix seconds (null = not known)
  written_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pool_day (
  pool_id TEXT NOT NULL,
  day_utc TEXT NOT NULL,          -- the UTC day, 'YYYY-MM-DD'
  fees_usd REAL,                  -- the day's LP fees in USD, valued at the day's prices
  fees_src TEXT,                  -- 'e' estimated (volume x rate) < 'x' exact (fee counters) < 's' exact (the day's swaps)
  fees_rank INTEGER NOT NULL DEFAULT 0,   -- 0 = unread, e 1, x 2, s 3
  fees_unconfirmed INTEGER,       -- 1 = a fee spike the day's swaps or volume don't back (history.json u.y); null with no fees
  volume_usd REAL,
  volume_src TEXT,                -- 'g' GeckoTerminal's day candle < 's' the day's swaps
  volume_rank INTEGER NOT NULL DEFAULT 0, -- 0 = unread, g 1, s 2
  tvl_usd REAL,                   -- what the pool holds at the day's end, at that day's prices
  tvl_src TEXT,                   -- 'r' recorded | 'b' balances at an archive block | 'm' the liquidity map: one reading a day
  tvl_rank INTEGER NOT NULL DEFAULT 0,    -- 0 = unread, 1 = read (the first reading stays)
  price REAL,                     -- token1 per token0 at the day's end (the daily row in the next day's first hour)
  lp_fee_rate REAL,               -- fee tier x the share LPs keep, as known when first written
  revisions INTEGER NOT NULL DEFAULT 0,   -- times a better source replaced a field (or a null gained a value)
  written_at INTEGER NOT NULL,
  revised_at INTEGER,
  PRIMARY KEY (pool_id, day_utc)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS pool_hour (
  pool_key INTEGER NOT NULL,      -- pools.pool_key
  hour INTEGER NOT NULL,          -- the UTC hour's start, hours since 1970
  sec INTEGER NOT NULL,           -- the row's own time: seconds into the hour (a pass time or a backfilled block's)
  span_s INTEGER,                 -- fees_usd covers the span_s seconds up to the row (null: no row before it)
  fees_usd REAL,                  -- LP fees from the row before (fee counters x the interval's liquidity), at the prices of the pass that first wrote it
  fees_rank INTEGER NOT NULL DEFAULT 0,   -- 0 = unread, 1 = read
  price REAL,                     -- token1 per token0
  liquidity REAL,                 -- the pool's active liquidity
  parked REAL,                    -- 0..1, the share of value parked away from the price
  revisions INTEGER NOT NULL DEFAULT 0,
  written_at INTEGER NOT NULL,
  PRIMARY KEY (pool_key, hour)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,             -- 'sweep' (v = the day of the daily sweep, n = the next pool group), 'w:YYYY-MM-DD' (n = rows written that day)
  v TEXT,
  n INTEGER
) WITHOUT ROWID;

-- migration: 2
-- valued: how the day's USD figures were valued when written. 1 = at the day's own prices (the candle's close within 3
-- days, GeckoTerminal's base token known): a fact, frozen. 0 = at the prices of the pass that wrote it (no close yet):
-- kept as first written, and replaced only by the same source valued at the day's close. NULL = written before this
-- migration (treated as 0).
ALTER TABLE pool_day ADD COLUMN valued INTEGER;

-- migration: 3
-- The raw scraped facts (docs/DATA.md "D1 raw: the scraped facts"; lib/d1raw.mjs; the owner's "save it into SQL, so we don't
-- have to re-scrape everything", 20 Dec 2026): what the scanner's slow reads found, kept for good so a lost cache (snapshots.json
-- sx, tv, gt; out/cache's hourly prices), a new server or a window that rolled off is filled from here before the network is
-- asked. Public market data only: never an owner field, a watch flag, a wallet, an amount held or a position; a pool or token
-- that is one of the owner's leak-sensitive strings is never written. Chain-agnostic: chain and pool or token ids are strings
-- (EVM: lowercase hex; Solana later: base58). Write-once with ranks: a row is inserted once; it changes only to a higher rank
-- (more of the same reading: every column then takes the new value where it has one, a non-zero figure is never replaced by 0)
-- or, at the same rank, where a null gains a value; null never replaces a value. rank 0 (nothing read) is never written. Each
-- change adds 1 to revisions. read_at: unix seconds the fact was read (null: not known, e.g. written from a cache by the
-- backfill). Only CREATE TABLE IF NOT EXISTS here, so a database whose tables exist already takes it again unharmed.
-- raw_exact_day: one pool's settled UTC day summed from its own swaps (snapshots.json sx). q = LP fees in token1 raw units
-- (token0's side at px), px = token1 raw per token0 raw at the day's last block, vq = the day's swap volume (token1 raw), f0 f1
-- v0 v1 = the split (fees and volume in each token's raw units). rank 1 = q, 2 = q + vq, 3 = q + the split, 4 = all. swaps =
-- swaps counted; src 'r' log nodes (a keyed provider first when its key is set) | 'x' the explorer (Etherscan).
CREATE TABLE IF NOT EXISTS raw_exact_day (
  chain TEXT NOT NULL,
  pool_id TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  q REAL, px REAL, vq REAL, f0 REAL, f1 REAL, v0 REAL, v1 REAL,
  swaps INTEGER,
  src TEXT,
  rank INTEGER NOT NULL,
  read_at INTEGER,
  revisions INTEGER NOT NULL DEFAULT 0,
  written_at INTEGER NOT NULL,
  PRIMARY KEY (chain, pool_id, day_utc)
) WITHOUT ROWID;
-- raw_tvl_day: one pool's TVL reading at a UTC day's end (snapshots.json tv). q = the holdings in token1 raw units (token0's
-- side at px), px = token1 raw per token0 raw at the reading, src 'r' recorded | 'b' balances at an archive block | 'm' the
-- liquidity map, b0 b1 = the two balances in raw units (the split). rank 1 = the reading, 2 = with the split.
CREATE TABLE IF NOT EXISTS raw_tvl_day (
  chain TEXT NOT NULL,
  pool_id TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  q REAL, px REAL,
  src TEXT,
  b0 REAL, b1 REAL,
  rank INTEGER NOT NULL,
  read_at INTEGER,
  revisions INTEGER NOT NULL DEFAULT 0,
  written_at INTEGER NOT NULL,
  PRIMARY KEY (chain, pool_id, day_utc)
) WITHOUT ROWID;
-- raw_gt_day: GeckoTerminal's day candle of a pool (snapshots.json gt): volume_usd, close_usd (USD per the base token), base =
-- which of the pool's tokens GeckoTerminal's base is (0 | 1). Settled days only (before the reading's UTC day). rank = how
-- many of volume and close it holds (1 | 2).
CREATE TABLE IF NOT EXISTS raw_gt_day (
  chain TEXT NOT NULL,
  pool_id TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  volume_usd REAL, close_usd REAL,
  base INTEGER,
  rank INTEGER NOT NULL,
  read_at INTEGER,
  revisions INTEGER NOT NULL DEFAULT 0,
  written_at INTEGER NOT NULL,
  PRIMARY KEY (chain, pool_id, day_utc)
) WITHOUT ROWID;
-- raw_price_day: one token's market USD prices over one settled UTC day (out/cache history-1h.json and history.json), packed:
-- pts = JSON [[seconds into the day, USD], …] ascending, n points. chain = the cache key's platform ('ethereum' | 'base'),
-- token = its address (WETH stands for the native coin, as the cache keys it). res 'h' hourly | 'd' daily points; src 'l'
-- DefiLlama | 'g' GeckoTerminal | 'c' CoinGecko. rank = n: a day is replaced only by a fuller reading of the same source.
CREATE TABLE IF NOT EXISTS raw_price_day (
  chain TEXT NOT NULL,
  token TEXT NOT NULL,
  res TEXT NOT NULL,
  src TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  n INTEGER, pts TEXT,
  rank INTEGER NOT NULL,
  read_at INTEGER,
  revisions INTEGER NOT NULL DEFAULT 0,
  written_at INTEGER NOT NULL,
  PRIMARY KEY (chain, token, res, src, day_utc)
) WITHOUT ROWID;
-- raw_day_block: each chain's UTC day start, the day's first block (snapshots.json sx b): found once from block headers, never
-- replaced.
CREATE TABLE IF NOT EXISTS raw_day_block (
  chain TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  block INTEGER NOT NULL,
  written_at INTEGER NOT NULL,
  PRIMARY KEY (chain, day_utc)
) WITHOUT ROWID;

-- migration: 4
-- What the page showed for each pool (docs/DATA.md "D1 scores: what the page showed"; lib/d1score.mjs; the owner's yes to "a small
-- table that saves each pool's score and APR once a day", 25 Dec 2026): one row a pool a UTC day, the figures of that day's last scan
-- (live.json's Pool and Window). A later scan of the same day replaces the whole row (revisions counts it); a finished day never
-- changes. Null: not read that scan (a dash on the page), never 0. Public market figures only: never a watch flag or anything of the
-- owner's; a pool or token that is one of the owner's leak-sensitive strings is never written.
CREATE TABLE IF NOT EXISTS pool_score_day (
  pool_key INTEGER NOT NULL,      -- pools.pool_key
  day_utc TEXT NOT NULL,          -- the scan's UTC day, 'YYYY-MM-DD'
  scan_at INTEGER NOT NULL,       -- the scan's time (live.json t), unix seconds
  code TEXT,                      -- the commit of the scanner that made the figures, 7 characters (null: not known)
  stale_at INTEGER,               -- a pool the scan could not read, shown with an earlier scan's figures: that scan's time; else null
  tvl_usd REAL,
  checks_failed INTEGER, checks_unrun INTEGER, warnings INTEGER,  -- counts: a failed check means no score
  gem_24h INTEGER,                -- the score, 0..100 (null: no score)
  fee_apr_24h REAL, net_apr_24h REAL,     -- fractions a year at the suggested range (1 = 100%): fees, and fees less LVR, swaps and gas
  agg_apr_24h REAL,               -- fees / the whole pool's TVL (what trackers show)
  days_24h REAL,                  -- the days the window really covered
  flags_24h INTEGER,              -- added together: 1 short, 2 fees unproven and held back, 4 one-off, 8 unconfirmed, 16 unchecked, 32 the fee APR by the map of the day 2x or more off, 64 days whose fees do not bear out the counters; null: no window
  gem_7d INTEGER, fee_apr_7d REAL, net_apr_7d REAL, agg_apr_7d REAL, days_7d REAL, flags_7d INTEGER,
  gem_30d INTEGER, fee_apr_30d REAL, net_apr_30d REAL, agg_apr_30d REAL, days_30d REAL, flags_30d INTEGER,
  revisions INTEGER NOT NULL DEFAULT 0,   -- times a later scan of the day replaced the row
  written_at INTEGER NOT NULL,
  PRIMARY KEY (pool_key, day_utc)
) WITHOUT ROWID;
