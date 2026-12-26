-- What the simulator's made-up wallets did (tools/simstore/README.md): a part run-<name>-<yyyymmdd>-<nn>.sqlite.gz. Nobody's real
-- wallet, size or rule. Kept small, with no index beside the primary keys, so that the same tables can go into Cloudflare D1
-- later: there every row written counts, and an index doubles the count. Times are unix seconds, UTC; money is dollars.
CREATE TABLE IF NOT EXISTS sim_run (
  run TEXT PRIMARY KEY, made TEXT NOT NULL, code TEXT,  -- code: the simulator's commit, "+changes" when it had uncommitted ones
  from_t INTEGER, to_t INTEGER, note TEXT, luck TEXT    -- luck: the reality check over all wallets (JSON)
) STRICT, WITHOUT ROWID;
-- One row a wallet. rules: every switch it ran under (JSON); the main ones are columns, so a switch's effect is one GROUP BY.
CREATE TABLE IF NOT EXISTS sim_wallet (
  run TEXT, w INTEGER, id TEXT NOT NULL, kind TEXT,      -- kind: wallet, scenario, pilot, or base (what the money would have done otherwise)
  chain TEXT, start_usd REAL, end_usd REAL, home TEXT, classes TEXT, ranking TEXT, width TEXT, recentre TEXT, pools INTEGER, better REAL, compound INTEGER, farm TEXT, fine INTEGER,
  rules TEXT, summary TEXT,                              -- summary: the run's other figures of this wallet (JSON)
  PRIMARY KEY (run, w)
) STRICT, WITHOUT ROWID;
-- The books at each midnight, and at the first and last hour; all but value count up from the start:
-- value = start + fees + price + divergence - gas - swaps + reward + reward_price - reward_sale
CREATE TABLE IF NOT EXISTS sim_wallet_day (
  run TEXT, w INTEGER, t INTEGER, value REAL, fees REAL, price REAL, divergence REAL, gas REAL, swaps REAL, reward REAL, reward_price REAL, reward_sale REAL,
  PRIMARY KEY (run, w, t)
) STRICT, WITHOUT ROWID;
-- Every range opened. closed_t and why are NULL while it was still open at the end.
CREATE TABLE IF NOT EXISTS sim_wallet_range (
  run TEXT, w INTEGER, id INTEGER, pool TEXT, opened_t INTEGER, closed_t INTEGER, why TEXT, tick_lo INTEGER, tick_hi INTEGER,
  liquidity REAL, usd_in REAL, fee_usd REAL, divergence REAL, hours INTEGER, hours_in INTEGER, more TEXT,
  PRIMARY KEY (run, w, id)
) STRICT, WITHOUT ROWID;
-- Every swap. cost: what went in less what came out, at market prices. path: the pools it went through (JSON).
CREATE TABLE IF NOT EXISTS sim_wallet_swap (
  run TEXT, w INTEGER, k INTEGER, t INTEGER, why TEXT, coin_in TEXT, coin_out TEXT, amount_in REAL, amount_out REAL, usd_in REAL, cost REAL, path TEXT,
  PRIMARY KEY (run, w, k)
) STRICT, WITHOUT ROWID;
