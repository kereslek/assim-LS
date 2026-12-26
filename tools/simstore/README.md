# The simulator's data, kept

`tools/sim` collects a year of public chain data into thousands of small files on a temporary machine. This folder turns the
finished months into SQLite files ("parts"), checks that each one gives back exactly the files it was made of, and keeps
them in a private Cloudflare R2 bucket. Public market data and made-up wallets only; nothing of the owner's.

| File | What it is |
|---|---|
| `schema.sql` | the tables of a data part, every column explained |
| `codec.mjs`, `pack.mjs` | files → part → the same files |
| `results.sql`, `results.mjs` | the made-up wallets' rules, swaps, ranges and daily books as a small part; the same rows as SQL files for D1 |
| `examples.mjs` | questions in SQL, and the functions that turn the chain's big numbers into ordinary ones |
| `client.mjs` | sends parts to the store and fetches them |
| `worker/sim-store.mjs` | the store: the Worker `assim-ls-sim-store` in front of the bucket `assim-ls-sim` |

## Every day

```
export SIM_DATA=/data/dir                           # as for tools/sim; only ever read here
node tools/simstore/pack.mjs status --out PARTS     # what is packed, what waits
node tools/simstore/pack.mjs pack --out PARTS --sim TREE     # each month once the collector has marked it done
node tools/simstore/pack.mjs pack --out PARTS --lists        # the lists too, as they stand (by themselves only at the end)
node tools/simstore/results.mjs save --run RUN_DIR --name train --out PARTS      # a finished run of the wallets

export NODE_USE_ENV_PROXY=1 SIM_STORE_URL=https://assim-ls-sim-store.<subdomain>.workers.dev SIM_STORE_KEY=/key/file
node tools/simstore/client.mjs push --parts PARTS   # what the store lacks; then every hash is compared
```

`--sim TREE` is the checkout the collector ran from: its commit goes into the part's manifest. Packing again takes only what
is new or changed since, into a further part (`-02`); in reading order the later part wins. The month before still adds to
the first day of a marked month, so most months get a second, tiny part. On a new machine, `pull` the parts first: packing
then goes on after them.

## Getting it back

```
node tools/simstore/client.mjs pull --parts PARTS
node tools/simstore/pack.mjs unpack --parts PARTS --to /data/dir      # every file checked against its hash; then tools/sim runs on it
node tools/simstore/examples.mjs PARTS/sim-base-2026-08-01.sqlite.gz  # or look inside without unpacking
```

Any SQLite program opens a part after `gunzip`. Without the key: Cloudflare's dashboard (R2 → `assim-ls-sim` → `parts/`), or
make a new key as below.

## How exact

A part holds, for every source file, the SHA-256 of its text. After packing, the finished part is opened again, every file is rebuilt
from its rows and must have that hash; if one has not, it is packed word for word, and if that fails too, there is no part.
A file whose shape the packer does not know is kept word for word and counted (`raw_files` in the manifest, and in the
packer's line). If that number is not 0, the collector's format has changed: teach `codec.mjs` the new shape.

Measured on the pilot (60 days, both chains): 363 MB of files → 213 MB of SQLite → 93 MB of parts. Most of the gain is the
ladder's counters, which are written only when they change (the view `tick_hour` shows every hour again).

## The store's rules

The Worker keeps them, whoever has the key: 90 MB a part, 1.5 GB in all, a request a second, 60 a minute and 2,000 a day; each
request signed (Ed25519: method, name, size, SHA-256, time), good for two minutes and once; a part that exists is never
replaced; nothing can be deleted through it; nothing is told without a signature. An upload that failed keeps its room for a
week, unless the same name arrives (or `guard.json` in the bucket is deleted: it holds only such notes). R2 is free up to 10 GB for the whole
account, which is shared: look at the bucket sizes in the dashboard before a large push.

- **The key.** `client.mjs keygen` makes it outside the repository, readable by its owner only (`SIM_STORE_KEY`, else
  `~/.assim-sim-store/upload.key`). Only its public half is in the repository: `worker/sim-store.pub`.
- **Machine or key lost, or the key in wrong hands:** run `keygen` on the new machine (after moving an old key file away), put the line it prints into
  `worker/sim-store.pub`, commit, push, start the workflow `sim-store` (`deploy`). The old key is dead from then on; the
  parts stay.
- **Not in use:** the workflow with mode `off` takes the Worker's address away; `deploy` brings it back.
- **A wrong part** can only be removed in Cloudflare's dashboard.

## Later, in D1

`results.mjs d1 --part … --out DIR` cuts the wallets' rows into SQL files of at most 5,000 rows, one for each day, beside the live
scanner's own writes (D1's free plan counts 100,000 rows a day for the whole account). The hourly data stays here: it is
far too large for D1's free 500 MB.
