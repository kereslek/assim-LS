-- A part of the wallet simulator's chain data (tools/simstore/README.md). Public market data only: no wallet, key or person.
-- One part = one SQLite file, one chain. Two kinds:
--   sim-<chain>-<YYYY-MM>-<nn>   the hourly and daily reads of one simulator month (from the 26th to the next 25th) and the pools followed in it
--   sim-<chain>-lists-<nn>       the lists that grow until the collection ends: who each pool and coin is, their ages, market prices
-- nn counts up: a later part of the same month holds only the files that came or changed after the earlier one was made; a
-- later lists part holds all lists. Read them in order; the later one wins.
--
-- Times are unix seconds, UTC. A day is its first second. On-chain integers beyond 2^53 are BLOBs: big-endian, no leading zero
-- bytes, zero = x''. examples.mjs has the functions that turn them into numbers (u256, growth, sqrtprice).
-- Missing is never zero: a value nobody could read is NULL.

CREATE TABLE manifest (k TEXT PRIMARY KEY, v TEXT) STRICT, WITHOUT ROWID;
-- format, part, chain, grp (month or lists), made (UTC), code (commit of the collector, "+changes" when it had uncommitted ones),
-- from_t, to_t, from_block, to_block, files, raw_files, json_bytes, rows (JSON: table -> rows)

-- Every source file this part holds. sha256 is that of the file's JSON text (unzipped); the unpacker must reproduce it.
CREATE TABLE file (
  fid INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, bytes INTEGER NOT NULL, sha256 BLOB NOT NULL,
  key_order TEXT,              -- only when a list in the file is not in the order of the ids: how to put it back (codec.mjs)
  more TEXT                    -- the few fields of the file that have no table (JSON)
) STRICT;
-- Files kept word for word: lists (kind 'list'), and any file whose shape the packer did not know (kind 'raw'; manifest raw_files).
CREATE TABLE raw_file (fid INTEGER PRIMARY KEY, body TEXT NOT NULL) STRICT;

-- Pools and coins named in this part, with what the collector knew of them when the part was made.
CREATE TABLE pool (
  pid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,   -- v3: the pool's address; v4: its 32-byte pool id
  v INTEGER, dex TEXT, coin0 TEXT, coin1 TEXT, fee INTEGER, -- fee in millionths (3000 = 0.3%)
  spacing INTEGER, hooks TEXT, more TEXT               -- more: the collector's other fields (JSON), such as why a pool was left out
) STRICT;
CREATE TABLE coin (cid INTEGER PRIMARY KEY, addr TEXT NOT NULL UNIQUE, sym TEXT, decimals INTEGER) STRICT;

-- Hourly: one read of all followed pools at one block. n > 0: a later read of the same hour for pools the earlier ones lacked.
CREATE TABLE hour_read (t INTEGER, n INTEGER, block INTEGER, ts INTEGER, l1_fee INTEGER, PRIMARY KEY (t, n)) STRICT, WITHOUT ROWID;
-- ts: the block's own time. l1_fee: Base only, wei, the L1 part of a transaction of about 700 bytes.
CREATE TABLE pool_hour (
  pid INTEGER, t INTEGER, n INTEGER,
  got INTEGER,                 -- 1 read, 0 the pool did not exist yet, NULL not read
  sqrt_price BLOB,             -- sqrt(token1/token0) in raw units, times 2^96
  tick INTEGER, liquidity BLOB,
  growth0 BLOB, growth1 BLOB,  -- global fee growth per unit of liquidity, times 2^128, wraps at 2^256
  protocol_fee INTEGER, lp_fee INTEGER, -- as the pool states them; lp_fee: v4 and Aerodrome only
  PRIMARY KEY (pid, t, n)
) STRICT, WITHOUT ROWID;
-- Aerodrome pools with a gauge, the same read.
CREATE TABLE gauge_hour (
  pid INTEGER, t INTEGER, n INTEGER, staked BLOB, reward_growth BLOB, reward_rate BLOB, updated INTEGER, reserve BLOB, period_end INTEGER,
  PRIMARY KEY (pid, t, n)
) STRICT, WITHOUT ROWID;

-- The ladder: each day up to eight ticks (rungs) around each pool's price, and every hour the fee growth beyond them.
-- part: 0, or yyyymm of the month list that added these pools.
CREATE TABLE rung_day (pid INTEGER, day INTEGER, part INTEGER, r REAL, PRIMARY KEY (pid, day, part)) STRICT, WITHOUT ROWID; -- r: the range's half-width then
CREATE TABLE rung (pid INTEGER, day INTEGER, part INTEGER, i INTEGER, tick INTEGER, PRIMARY KEY (pid, day, part, i)) STRICT, WITHOUT ROWID;
CREATE TABLE tick_hour_read (day INTEGER, part INTEGER, j INTEGER, PRIMARY KEY (day, part, j)) STRICT, WITHOUT ROWID; -- the hours read: j = 0..24 after the day's start
-- feeGrowthOutside of rung i. A row stands from hour j until the next row of the same rung and day: it is written only when the
-- reading changed (it does so only when the price crosses the tick). Both NULL: not read, or no range ends at that tick any more.
CREATE TABLE tick_read (pid INTEGER, day INTEGER, part INTEGER, i INTEGER, j INTEGER, out0 BLOB, out1 BLOB, PRIMARY KEY (pid, day, part, i, j)) STRICT, WITHOUT ROWID;
-- The same with one row for every hour read (slower; ask for one pool and day).
CREATE VIEW tick_hour AS SELECT r.pid, r.day, r.part, r.i, r.tick, h.j, r.day + 3600 * h.j AS t, x.out0, x.out1
  FROM rung r JOIN tick_hour_read h ON h.day = r.day AND h.part = r.part
  JOIN tick_read x ON x.pid = r.pid AND x.day = r.day AND x.part = r.part AND x.i = r.i
   AND x.j = (SELECT max(y.j) FROM tick_read y WHERE y.pid = r.pid AND y.day = r.day AND y.part = r.part AND y.i = r.i AND y.j <= h.j);

-- PancakeSwap's CAKE farms on Base, hourly.
CREATE TABLE farm_hour (t INTEGER PRIMARY KEY, ts INTEGER, total_alloc INTEGER, cake_per_s REAL, period_start INTEGER, period_end INTEGER) STRICT;
CREATE TABLE farm_pool_hour (
  pid INTEGER, t INTEGER, got INTEGER, -- got 0: no such farm yet
  alloc INTEGER, staked REAL, growth BLOB, updated INTEGER, PRIMARY KEY (pid, t)
) STRICT, WITHOUT ROWID;

-- Daily: what each v3 pool holds and each coin's supply (raw units, as the nearest double). Hourly: base fee and median tip (wei).
CREATE TABLE pool_day (pid INTEGER, day INTEGER, bal0 REAL, bal1 REAL, PRIMARY KEY (pid, day)) STRICT, WITHOUT ROWID;
CREATE TABLE coin_day (cid INTEGER, day INTEGER, supply REAL, PRIMARY KEY (cid, day)) STRICT, WITHOUT ROWID;
CREATE TABLE gas_hour (day INTEGER, t INTEGER, base_fee INTEGER, tip INTEGER, PRIMARY KEY (day, t)) STRICT, WITHOUT ROWID;

-- The swap samples the universe is found by: all Swap events of the 100 blocks that end at t, per pool.
CREATE TABLE sample (t INTEGER PRIMARY KEY, block INTEGER, logs INTEGER) STRICT;
CREATE TABLE sample_pool (
  t INTEGER, ord INTEGER, pid INTEGER, v INTEGER, dex TEXT, swaps INTEGER,
  in0 REAL, in1 REAL,          -- raw units paid in on each side
  sqrt_price REAL, liquidity REAL, fee INTEGER, -- after the last swap; fee: v4 only
  PRIMARY KEY (t, ord)
) STRICT, WITHOUT ROWID;

-- The pools followed (list: the file, one a month) with the sample times at which each met the rule (met: JSON array); a wallet
-- may see a pool only at those times. Lists parts: market prices (DefiLlama) of every followed coin.
CREATE TABLE coin_price (cid INTEGER, t INTEGER, usd REAL, PRIMARY KEY (cid, t)) STRICT, WITHOUT ROWID;
CREATE TABLE followed (list TEXT, pid INTEGER, met TEXT, PRIMARY KEY (list, pid)) STRICT, WITHOUT ROWID;
