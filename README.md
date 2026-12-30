# sim-noirwire

One always-on Node service for NoirWire Dark Pool on Solana mainnet. It quotes the
SOL-PERP book with a house market maker, opens trading accounts through the gate,
and serves read-only market data. The public terminal trades with real USDC at
https://terminal.noirwire.com. Test modes use test tokens and can run
noise-trading bots and a test liquidator on a separate deployment.

Full design: [docs/DESIGN.md](docs/DESIGN.md).

## What it does

1. **Prices in.** With `VENUE=memory`, polls Jupiter's price API v3 (no key) for SOL and
   NVDAx every couple of seconds and publishes them to the in-process order book. With
   `VENUE=rollup` the mark is the program's own, read from chain.
2. **Markets.** `NSOL-PERP` and `NNVDA-PERP` (perpetuals, cross-margined, 10% initial / 5%
   maintenance margin, funding, liquidation) and `NSOL-NUSD` (spot). All three trade against
   `MemoryVenue`, an in-process matching engine with price-time priority and integer
   (`bigint`) math throughout.
3. **Bots.** A house market maker quotes a ladder on each side of the mark price, skewed
   away from its own inventory and capped at a hard position limit. A pool of noise takers
   sends small random market orders so the tape moves. A liquidator scans for
   undercollateralized accounts. A funding updater ticks the funding index.
4. **Fund button.** `POST /v1/fund` gives a new address 5,000 test dollars, once, with a
   per-IP rate limit on top.
5. **Public data.** Markets, tape, candles (1m/5m/15m/1h) and counters over HTTP and one
   websocket, with bot and user activity always counted and labelled separately.
6. **Dev trading.** Three routes let a browser trade against `MemoryVenue` directly, for
   local development only.
7. **Load test.** `make loadtest` drives `MemoryVenue` with concurrent traders and reports
   throughput and time-to-ack.

## Run locally

```sh
make install
cp .env.example .env
make dev            # http://localhost:4100, VENUE=memory, DEV_TRADING=1
```

```sh
curl http://localhost:4100/v1/health
curl http://localhost:4100/v1/markets
curl -X POST http://localhost:4100/v1/fund -H 'content-type: application/json' \
  -d '{"address":"5B9h8RBpkNhRJkWGZMUAtsf3AZsDpAfKfpLm7dY9xyW8"}'
```

With `DEV_TRADING=1` (the `.env.example` default), a browser can trade before the on-chain
client exists:

```sh
curl -X POST http://localhost:4100/v1/dev/orders -H 'content-type: application/json' \
  -d '{"address":"my-dev-trader","market":"NSOL-NUSD","side":"buy","type":"ioc","price":"100","size":"1"}'
```

## Run on the real program

`VENUE=rollup` runs the same service on the on-chain order book program instead of the
in-process engine: every bot is an ordinary trader with its own seat and one-time order
keys, and the tape, marks and counters are read back from the chain. The marks and
funding are the program's own; this service publishes no price. How it works: [docs/DESIGN.md](docs/DESIGN.md), "The rollup venue".

It needs the order book repository beside this one (`../orderbook-noirwire`, or set
`ORDERBOOK_REPO`), built, with its own tools installed (see its README).

```sh
make docker-up      # local network on this machine, set up, this service in a container on it
curl http://localhost:4100/v1/health
make docker-logs
make docker-down
make docker-test    # up, wait for health, smoke check over the published port, down
make test-rollup    # the integration suite: local network, service in-process, real transactions
```

`docker compose --profile terminal up` after `make docker-up` adds the trading terminal
from `../terminal-noirwire` on port 3100. Set `SIM_HOST_PORT` to publish the service on
another port. The local network uses ports 8899, 7799 and 6699; these targets refuse to
start a second one and never stop one they did not start.

With `make docker-up` the local network itself runs on this machine, not in a container,
and the containers reach it through `host.docker.internal`.

To run everything in containers, the network included:

```sh
make docker-up-all    # network container, one-shot set-up container, then this service
curl http://localhost:14100/v1/health
make docker-down-all
make docker-test-all  # up, wait for health, smoke check over the published port, down
```

This needs only Docker and the order book repository's build outputs
(`target/deploy/noirwire_orderbook.so` and `sdk/dist`); it says which one is missing. It
uses none of the ports above, so it runs beside a network on this machine: the service is
published on 14100 (`ALL_SIM_HOST_PORT`) and the network on 18899/18900, 17799/17800 and
16699/16700 (`NETWORK_PORT_PREFIX`, `1` by default, goes before each port).
`make docker-up-all TERMINAL=1` adds the trading terminal.

The network image is linux/amd64, because the Solana test validator has no Linux arm64
build. On an Apple machine it runs under Docker Desktop's Rosetta emulation, which is on
by default; see [docs/DESIGN.md](docs/DESIGN.md), "Local run in Docker", for what was
measured. The first build downloads the Solana release and takes several minutes.

The client package is consumed as a release file, `vendor/noirwire-orderbook-<version>.tgz`.
`make sdk-update` copies a fresh build from the order book repository (`make sdk` there).
Once releases are published, the `file:` path in `package.json` becomes the release URL
and `vendor/` goes away.

Variables for `VENUE=rollup` (all in [.env.example](.env.example); the service refuses to
start when a required one is missing or a key is not the one the deployment names):

| Variable                                                                                      | Required   | What it is                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SOLANA_RPC_URL`                                                                              | yes        | Solana. Checked once at start against `NETWORK`: mainnet only with `NETWORK=mainnet`                                                                                                                                                                                      |
| `ROLLUP_RPC_URL`, `ROLLUP_WS_URL`                                                             | yes        | The rollup's private endpoint through the query filter, and its websocket                                                                                                                                                                                                 |
| `DEPOSIT_RPC_URL`                                                                             | no         | Overrides where deposits are sent; by default the deployment's `depositUrl`                                                                                                                                                                                               |
| `PUBLIC_SOLANA_RPC_URL`, `PUBLIC_ROLLUP_RPC_URL`, `PUBLIC_ROLLUP_WS_URL`                      | no         | The URLs `GET /v1/deployment` tells browsers to use; by default the service's own                                                                                                                                                                                         |
| `DEPLOYMENT_PATH` or `DEPLOYMENT_JSON`                                                        | yes        | The deployment description the order book repository's set-up prints                                                                                                                                                                                                      |
| `GATE_SECRET_KEY`, `FAUCET_SECRET_KEY`                                                        | yes        | Secret keys as JSON arrays of 64 bytes: co-sign openings, deposit (faucet: only if any)                                                                                                                                                                                   |
| `GATE_SECRET_KEY_FILE`, `FAUCET_SECRET_KEY_FILE`                                              | instead    | The path of each keypair file, in place of the key itself, for a run on your own machine                                                                                                                                                                                  |
| `BOT_TRADER_SEEDS`                                                                            | yes        | One 32-byte hex seed per bot trader, comma separated (10 with the defaults)                                                                                                                                                                                               |
| `NOISE_TAKERS_ENABLED`, `LIQUIDATOR_ENABLED`                                                  | no         | `0` opens and starts none of them, leaving the house makers alone (both `1` by default)                                                                                                                                                                                   |
| `EXIT_TRADERS`, `EXIT_TRADER_INTERVAL_MS`                                                     | no         | How many exit traders run beside `HOUSE_MAKER_PROGRAM_LAYOUT=1` (none by default) and how often each acts; each opens positions with take profits and stop losses sent with the order and checks every listing of them (see the file)                                     |
| `ISOLATED_TRADERS`, `ISOLATED_TRADER_INTERVAL_MS`                                             | no         | How many isolated traders run beside `HOUSE_MAKER_PROGRAM_LAYOUT=1` (none by default) and how often each acts; each holds one market in isolated margin, moves margin into and out of its bucket and checks it against its own books (see the file)                       |
| `WITHDRAWERS`, `WITHDRAWER_INTERVAL_MS`                                                       | no         | How many withdrawers run beside `HOUSE_MAKER_PROGRAM_LAYOUT=1` (none by default) and how often each acts; each withdraws part and all of its collateral and checks the profit wait (see the file)                                                                         |
| `VAULT_DEPOSITORS`, `VAULT_DEPOSITOR_INTERVAL_MS`                                             | no         | How many vault depositors run beside `HOUSE_MAKER_PROGRAM_LAYOUT=1` (none by default) and how often each acts; each deposits into the maker vault, withdraws its shares, claims and checks each close against its share price (see the file)                              |
| `SERVICE_LOCATION`                                                                            | no         | Where the service runs; labels the latency figure                                                                                                                                                                                                                         |
| `HOUSE_MAKER_RISK_RULES`                                                                      | no         | `1` makes the house maker follow the risk rules (always on, mainnet, except with the program layout; see below)                                                                                                                                                           |
| `HOUSE_MAKER_SHARED_BUDGET`                                                                   | no         | `1` has the perpetual house makers quote from one seat and one margin budget, planned together each cycle (at most 56 orders; memory venue only, refused with `VENUE=rollup`). Off by default                                                                             |
| `HOUSE_MAKER_PROGRAM_LAYOUT`                                                                  | no         | `1` quotes all eleven markets of the shared-budget layout from one house seat (rollup venue). Without the next layout and the seat's budget enabled by the admin it names the missing step and refuses to start. Off by default. See `.env.example`                       |
| `IDLE_AFTER_MS`                                                                               | no         | How long the service keeps trading after the last request, with no socket (10 minutes)                                                                                                                                                                                    |
| `IDLE_AFTER_LAST_SOCKET_MS`                                                                   | no         | How long it keeps trading after the last stream socket closes (15 seconds)                                                                                                                                                                                                |
| `ENABLED_MARKETS`                                                                             | no         | Catalogue symbols of the markets to run, comma separated, for example `SOL,BTC`. Unset, the built-in table is used as it is. A symbol that is unknown, or that has no trading parameters yet, stops the start                                                             |
| `HEALTHCHECK_URL`                                                                             | no         | An address the maker calls after a good requote, at most every 15 s, for an outside monitor                                                                                                                                                                               |
| `KEEPER_HEARTBEAT_FILE`, `KEEPER_HEARTBEAT_MAX_AGE_MS`                                        | mainnet    | The keeper writes the time of its last healthy sweep (Unix ms) here; trading is not ready when it is old or missing (30 s)                                                                                                                                                |
| `SIGNED_OWNER_ACTIONS`                                                                        | no         | `1` opens accounts with a message the owner signs instead of a transaction (off by default; only after the program upgrade that adds the signed instructions)                                                                                                             |
| `MAGICBLOCK_QUESTS_API_KEY`, `QUEST_GET_STARTED_ID`, `QUEST_THREE_DAYS_ID`, `QUEST_STREAK_ID` | no         | Quest points: with all four set, `/v1/quests/*` exists and completions are pushed to MagicBlock (see docs/DESIGN.md, "Quest points"); with any missing, none of it starts                                                                                                 |
| `QUEST_FIRST_DEPOSIT_ID`, `QUEST_DEPOSIT_SPONSOR`                                             | no         | The "Make your first deposit" quest (see docs/DESIGN.md, "Quest points"): its quest number and the public key of the gasless fee sponsor. On only with both set; otherwise it is off and the other three behave as before                                                 |
| `DEPOSIT_SPONSOR_SECRET_KEY_FILE`                                                             | no         | Mainnet: the keypair file of the deposit sponsor (see "Sponsored deposits"). The deployment must then name its `validator`, or the service refuses to start. Unset, routes answer 503; with the two quest settings above, the first deposit quest counts gasless deposits |
| `DEPOSIT_SPONSOR_FEE_ATOMS`, `DEPOSIT_SPONSOR_RENT_FEE_ATOMS`, `DEPOSIT_SPONSOR_MIN_ATOMS`    | no         | The fee the wallet pays the sponsor, the rent fee a transaction that makes a USDC account pays on top, and the least a deposit moves, in USDC atoms (10000, 150000 and 1000000)                                                                                           |
| `DEPOSIT_SPONSOR_MAX_PRIORITY_LAMPORTS`                                                       | no         | The most priority fee a sponsored transaction may carry, its compute unit limit times its price, in lamports (1000000, 0.001 SOL)                                                                                                                                         |
| `DEPOSIT_SPONSOR_MIN_SOL_LAMPORTS`, `DEPOSIT_SPONSOR_HOURLY_LAMPORTS`                         | no         | The sponsor answers 503 when its SOL less its promised worst-case spending is under the first (50000000, 0.05 SOL), or the last hour's promises would pass the second (300000000, 0.3 SOL)                                                                                |
| `DEPOSIT_SPONSOR_MAX_KEYS_PER_OWNER`                                                          | no         | Different deposit keys the sponsor makes for one wallet (2); a FUND for another new key is refused                                                                                                                                                                        |
| `DEPOSIT_SPONSOR_MAX_RETURNS`                                                                 | no         | Returns signed for one deposit key, to the wallet it was made for (3)                                                                                                                                                                                                     |
| `DEPOSIT_SPONSOR_IP_PER_MINUTE`, `DEPOSIT_SPONSOR_OWNER_PER_MINUTE`                           | no         | Requests per minute to each sponsor route from one network address and for one owner (6 and 3)                                                                                                                                                                            |
| `MAGICBLOCK_QUESTS_URL`                                                                       | no         | Where completions are pushed (`https://quests.magicblock.app/api/validators/push`); must be https, or http on this machine                                                                                                                                                |
| `HEDGE_ENABLED`                                                                               | no         | `1` runs the hedge controller (off by default; needs the risk rules; see "The hedge controller")                                                                                                                                                                          |
| `HEDGE_VENUE_MODULE`, `HEDGE_VENUE_*`                                                         | with hedge | Absolute path of the hedge venue module (required with `HEDGE_ENABLED=1`, ignored otherwise); every other `HEDGE_VENUE_*` is passed to it without the prefix                                                                                                              |
| `HEDGE_SOFT_UNHEDGED_NUSD`, `HEDGE_HARD_UNHEDGED_NUSD`                                        | no         | Unhedged exposure that makes the hedge lagging (100) and blind (250); soft must be below hard                                                                                                                                                                             |
| `HEDGE_CONFIRM_TIMEOUT_SECONDS`, `HEDGE_MAX_LEVERAGE`                                         | no         | Seconds without a venue confirmation before lagging (60); margin cap as a multiple of the hedge account's margin (3)                                                                                                                                                      |
| `ROLLUP_MAKER_LEVEL_NUSD`, `ROLLUP_TAKER_MIN_NUSD` / `_MAX_`                                  | no         | Bot order sizes as notional                                                                                                                                                                                                                                               |
| `LIQUIDATOR_SEATS_PER_TICK`                                                                   | no         | Consecutive seats the liquidator sweeps in one call per market per tick; the sweep walks the exchange's whole seat capacity                                                                                                                                               |

### Running the parts as separate processes

`node dist/main.js` runs everything in one process, as ever. For a cluster, the same image has three
more entry points, each of which loads only its own settings, credentials and `DATA_DIR`, and
answers its own `/v1/health`. All three need `VENUE=rollup`.

| Entry point        | Role    | Holds                                | Serves                                                        |
| ------------------ | ------- | ------------------------------------ | ------------------------------------------------------------- |
| `dist/maker.js`    | `maker` | `BOT_TRADER_SEEDS`; never a gate key | its own health only                                           |
| `dist/gate.js`     | `gate`  | the gate key, the seat record        | the account desk (`/v1/open`, or the fund routes off mainnet) |
| `dist/data-api.js` | `data`  | no key at all                        | market data, the stream, `/v1/deployment`                     |

A process refuses to start with a credential that is not its role's (the message names the variable,
never the value). The maker never signs in the gate: a seat that exists is found with the owner key
alone, and a seat that is missing stops it with a message to open it from the gate. The data API's
readiness does not depend on the maker quoting.

The keeper's heartbeat can come over the network instead of the file. Set `KEEPER_HEARTBEAT_URLS`
(`id=url`, comma separated, one per keeper) and `KEEPER_HEARTBEAT_SECRETS_FILE` (`id=secret` per line,
32 characters or more). Each keeper answers `GET <url>?nonce=<random>` with a JSON status and the header
`x-keeper-signature`, the hex HMAC-SHA256 of the exact body under its own secret. The status is
`{ v: 1, keeper, network, nonce, issuedAtMs, healthy, sweepSeq, sweepCompletedAtMs, failedSteps }`: `nonce`
echoes the request, `healthy` is true only for a sweep that did not fail, ended no market at "stale price"
and left no ALERT standing, and both times are the keeper's own clock (only their difference is used).
`KEEPER_HEARTBEAT_MIN_HEALTHY` (1) says how many keepers must be fresh and healthy. A lost transport or
an unhealthy sweep makes the maker go dark once the last healthy sweep is `KEEPER_HEARTBEAT_MAX_AGE_MS`
old, as a stale file does, so one failed sweep does not pull the quotes; a wrong answer (bad signature,
wrong nonce, another network) counts at once, and so does an unhealthy keeper that has had no healthy
sweep yet. Setting both the file and the URLs stops the start.

`REQUIRE_KEY_CHECKPOINT` (on by default on mainnet): a maker whose seat exists but whose saved order key
checkpoint is missing, or no longer fits the chain, refuses to start instead of replacing its order keys
(the replacement is unconditional on chain, so any other copy holding the owner key can take the keys back
with it). A view that still holds the first four keys is picked up as it is. To reset deliberately, with
every other instance stopped: `npm run reset-order-keys` lists the owners, and `-- --confirm <owner address>`
replaces that owner's keys and saves the checkpoint.

### Mainnet mode

`NETWORK=mainnet` runs only what a live market needs: the house maker, the gate and the
read-only market data API. It never starts a faucet, noise takers, the test liquidator, a
price publisher or the test endpoints, and it stops at start-up, naming everything wrong
at once, if any of them is configured. No other `NETWORK` value changes behaviour: it stays
a label, and a service whose `SOLANA_RPC_URL` is mainnet but whose `NETWORK` is not
`mainnet` still refuses to start.

What mainnet requires (the service says which is missing):

- `VENUE=rollup`, and a Solana at `SOLANA_RPC_URL` whose genesis hash is mainnet's.
- Everything secret or definitive comes from a mounted file, never an environment
  variable's content: `GATE_SECRET_KEY_FILE`, `BOT_TRADER_SEEDS_FILE` (hex seeds, one per
  line or comma separated) and `DEPLOYMENT_PATH`. `GATE_SECRET_KEY`, `BOT_TRADER_SEEDS` and
  `DEPLOYMENT_JSON` are refused.
- The deployment description must be a mainnet one: `network` is `mainnet`, no faucet, and
  the quote token is the real USDC mint.
- `PUBLIC_SOLANA_RPC_URL`, `PUBLIC_ROLLUP_RPC_URL` and `PUBLIC_ROLLUP_WS_URL`, different
  from the private three and carrying no user name, password or query string. The rollup pair
  may equal its private address only when that is exactly `https://mainnet-tee.magicblock.app`
  for the RPC address and `wss://mainnet-tee.magicblock.app` for the websocket, with no
  trailing slash, since that endpoint signs each user in with their own token. These are the
  only addresses `GET /v1/deployment` serves; the private ones may hold an API key and are
  never served. They are also hidden from every logged or served error text.
- `TRUSTED_PROXY_HOPS`: how many reverse proxies sit in front (`0` if none), so the
  per-IP limits see the caller and not the proxy.
- `GATE_INVITES_FILE`: the invite list the gate signs for (see "The gate" below). An
  empty file is valid and admits nobody.
- An empty `DATA_DIR`, or one a mainnet run saved: a snapshot from another network is
  refused. It must be a disk that survives restarts, because the gate's record of the
  seats it signed for lives in it.

While it runs: the service is never put to sleep (the maker quotes whether or not anyone is
watching); `/v1/fund/*` and `/v1/dev/*` answer 404, and `/v1/open/*` is the only route that
writes; markets, tape and candles carry
`simulated: false` and the quote is `USDC`; each address is limited to
`PUBLIC_RATE_LIMIT_PER_MINUTE` requests a minute (429 with `retry-after`) and
`PUBLIC_SOCKETS_PER_IP` open stream sockets; and `GET /v1/health` is the container's
health probe (the image's `HEALTHCHECK` already calls it).

#### The gate: who gets an account on mainnet

The gate co-signs `open_trader`, the transaction that gives a person a seat on the
exchange. On mainnet it signs only for invited people. Devnet is unchanged: it keeps the
fund routes and signs for anyone, within its per-IP limit.

A person opens an account in two requests, like the devnet fund button but with no grant
(they deposit their own USDC in a transaction of their own):

1. `POST /v1/open/prepare` with `{ owner, orderKeys: [4 keys], invite? }`. If the rules
   below say yes, the answer is `{ transaction, expiresAtMs }`: one transaction whose only
   instruction is `open_trader`, with the gate as fee payer, already signed by the gate
   (wallets only leave a transaction alone when it carries a signature) and waiting for
   the owner's.
2. `POST /v1/open/submit` with `{ owner, transaction }`, the same transaction signed by
   the owner. The gate checks it is byte for byte the one it prepared, that the gate's
   signature is still on it and every signature is valid, checks the rules again, and
   sends it. The seat was already written down on disk at prepare. The answer is
   `{ reference }`.

A prepared transaction is signed by the gate, so whoever holds it and the owner's
signature could send it to the rollup without calling submit. That is why the seat is
written down at prepare, before the signature leaves the service: the day's limit, the
per-address limit and the invite's single use count it from then on, whichever way it is
sent. It can only open a seat for that same invited owner, and it expires with its
blockhash. A second prepare for an owner who holds a seat reuses it, since the program
opens one seat per owner: the same transaction comes back while it is valid for the same
order keys, otherwise a fresh one replaces it and the older one is refused at submit.

A transaction that is never submitted keeps its seat reserved until its blockhash can no
longer land. Then the service asks the chain for the transaction: if it succeeded at
finalized the seat is recorded as opened; if every signature is not found, or failed at
finalized, the seat and the invite are freed. If the chain cannot be read, or shows a
transaction as processed, as succeeded or failed only at confirmed, the seat stays reserved
and the operator's log says so. The same applies to a transaction that was submitted: the
caller is answered when the rollup executes it, but the seat is recorded as opened only
once it is finalized. This runs on the next prepare. The gate's
signatures and the last valid block height are kept in `gate-seats.json` with the seat, so
a seat left unsettled by a restart is settled the same way. Prepares are handled one at a
time, so two asks at once cannot both pass on the same count. A submit while the same
transaction is being sent is refused with 409. A refusal by the rollup's endpoint at the
door does not free the seat, because whoever holds the signed bytes can still send them: the
sweep decides. Neither does a refusal by the program, since a failure seen at confirmed can
be on a fork that is dropped. Asking again with other order keys (a second device) is
answered with a 409 until the earlier transactions can no longer land and none is pending,
about a minute, because one of them could still open the account with its own keys. If one
had landed at finalized, the answer is a 409 that the account exists. The same keys get a
transaction at once.

Operational note: the rollup reports every executed transaction as finalized, and a
transaction it never executed as not found. A status lost to a rollup crash or to ledger
eviction also reads as not found, so the sweep could free a quota place for an account that
did open, or sign a retry with other order keys for an account that opened with the earlier
ones (the owner then replaces the order keys from the terminal). The program's own daily seat
limit still caps openings on chain.

The rules, in the order they are checked. A refusal says why in `error` and what to do:

| Status | Why                                                                                                  |
| ------ | ---------------------------------------------------------------------------------------------------- |
| 403    | The owner key is not on the invite list, the invite needs its code and none was sent, or it is wrong |
| 409    | The invite was used already (an invite opens one account), or the owner key already has an account   |
| 503    | The day's seats are all given out, the service is still starting, or the seat could not be recorded  |
| 429    | This network address has opened its account for the day                                              |

**The invite list** is a text file the operator edits, named by `GATE_INVITES_FILE`. It is
read again whenever its size or modified time changes, so adding or removing a line needs
no restart and takes effect on the next request. One entry per line, `#` starts a comment:

```
# an owner key invited by address
<owner public key>
# an invite code (12 to 64 letters, digits, - or _), good only for the key after it
launch-friends-0001 <owner public key>
```

A line that cannot be used is logged with its line number and left out, and a code given
to two keys is left out entirely, so a typo admits nobody rather than the wrong person. If
the file cannot be read after it once could, nobody is admitted until it can be again. A
missing file stops the start. A code is a secret the person must send as `invite`; a key
line needs nothing but the key.

**At most one seat per invite.** Each seat the gate signs for is written to `gate-seats.json`
in `DATA_DIR` before the signature goes on, under its invite (the key, or a hash of the
code). That file is what makes an invite single use and what the limits count, so a restart
does not reset them. If it exists and cannot be read, the service does not start, because
starting would forget who already has a seat. Back it up with the rest of `DATA_DIR`. A seat
the rollup refused, or that never left the gate, is taken out again and the invite works
again; a seat that was sent and never confirmed stays on record, can be tried again, and
counts once however many times it is tried. If the rollup then answers that the account exists
already, the earlier try did open it, and the seat is kept. It keeps no network address, only a
short keyed hash of one, and drops even that once its UTC day is over. The key is
`gate-seats.json.key`, created on the first seat with mode 0600 and read by this service alone.
If the key file is lost or damaged, delete it: the day's count per address then starts over.

**Limits per day** (a UTC day, like the program's own):

- `GATE_SEATS_PER_DAY` (default 3): accounts the gate signs for. The limit that applies is
  the smaller of this and one under the exchange's `max_seats_per_day`, which the service
  reads from the chain, so the program's own limit is never the first to refuse and one
  seat stays free for the operator. Until the service has read the exchange it signs
  nothing.
- `GATE_SEATS_PER_IP_PER_DAY` (default 1, not more than the one above): accounts for one
  network address. With `TRUSTED_PROXY_HOPS` set right, that is the caller's address.

Seats opened by the operator's own keys count in the program's limit but not in these;
leave room for them when you set `max_seats_per_day`.

**Signed messages (`SIGNED_OWNER_ACTIONS=1`).** Off by default, and to be turned on only after
the program upgrade that adds the signed instructions. The owner then approves the opening by
signing a message instead of a transaction. `POST /v1/open/prepare` answers
`{ ownerAuth: "message", expiresAt, expiresAtMs }` (`expiresAt` in unix seconds on the rollup's
clock, 100 seconds ahead) and signs nothing; `POST /v1/open/submit` takes
`{ owner, signature, expiresAt }` (`signature` is 64 bytes, base64). The gate rebuilds the
message from the keys and expiry it prepared, refuses anything but the owner's signature over
it, and only then reserves the seat, builds the transaction (the gate pays and signs alone),
records its signature and last valid block height, and sends. Off, `prepare` answers
`ownerAuth: "transaction"` with the gate-signed transaction, as before. `GET /v1/deployment`
carries the same `ownerAuth`.

**What is logged.** One line per decision, to the service's log, with the owner's public
key and nothing else about the person: no invite code, no network address.

```
sim-noirwire: gate: <owner public key> prepare admitted
sim-noirwire: gate: <owner public key> submit admitted, sending
sim-noirwire: gate: <owner public key> account opened
sim-noirwire: gate: <owner public key> prepare refused: this address is not on the invite list. Ask for an invite, then try again
```

**The files and settings the gate needs on mainnet,** and how the deployment provides them:

| What                                                | Where it comes from                                                                                                                                                                                 |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GATE_SECRET_KEY_FILE`                              | A keypair file mounted read-only. It must be the gate key the exchange names, and the service user must be able to read it                                                                          |
| `GATE_INVITES_FILE`                                 | The invite list. Mount the folder that holds it, read-only, not the single file: an editor that saves by replacing the file leaves a one-file mount looking at the old copy, and edits never arrive |
| `DATA_DIR`                                          | A writable folder that survives restarts and redeploys. Holds `gate-seats.json` and the maker's files. Wiping it forgets who has a seat                                                             |
| `GATE_SEATS_PER_DAY`                                | Environment variable, optional                                                                                                                                                                      |
| `GATE_SEATS_PER_IP_PER_DAY`                         | Environment variable, optional                                                                                                                                                                      |
| `TRUSTED_PROXY_HOPS`                                | Environment variable, required: without the right number the per-address limit counts the proxy as the one caller                                                                                   |
| `ALLOWED_ORIGINS`                                   | Environment variable: the terminal's origin, so a browser may call `/v1/open`                                                                                                                       |
| `SOLANA_RPC_URL`, `ROLLUP_RPC_URL`, `ROLLUP_WS_URL` | Environment variables as for the rest of mainnet. The gate sends the opening through the rollup endpoint as the gate key, signed in the same way as the maker                                       |

The gate key needs no funds; it co-signs only `open_trader`, and the program bounds a
stolen one to `max_seats_per_day` seats a day. To change which key is
the gate, the exchange's admin sends `update_exchange`, then the file is replaced and the
service restarted.

#### The maker's risk rules

On mainnet the house maker always follows its risk rules (`HOUSE_MAKER_RISK_RULES=1`, which
elsewhere is off by default and on mainnet cannot be set to 0), unless `HOUSE_MAKER_PROGRAM_LAYOUT=1`
is on. The program layout has its own protections and the risk rules, which belong to the
per-market makers, are then off. On mainnet it needs `HOUSE_MAKER_PROGRAM_BUDGET_NUSD` and
`HOUSE_MAKER_PROGRAM_TOTAL_LIMIT_NUSD` given (never defaulted), a total limit the budget can
carry at 5x with its safety margin, `HOUSE_MAKER_PROGRAM_SAFETY_BPS` between 500 and 5000, and
`DATA_DIR` named, where the kill switch file lives. It pulls every quote once its equity falls
more than 10% under the budget, and writes `program-maker-loss-stop.json` to `DATA_DIR`. While
that file is there the maker quotes nothing, through any restart and however far its equity
recovers. To clear the stop, look at why the seat lost, then remove the file and restart the
service; removing it while the service runs changes nothing until the restart. A file that
cannot be read holds every quote pulled too. The rest of this section describes the
per-market makers:

- **Quotes expire.** Every resting order carries the program's own expiry, the requote
  interval plus 10 s, so a maker that dies leaves no quote standing for longer than that.
  A stop of the service cancels its quotes first.
- **A reference price.** It quotes around the median of the public tickers of Coinbase,
  Kraken and OKX, not around the NoirWire mark. It needs at least two exchanges (none older
  than 10 s), within 30 bps of each other; else it pulls its quotes and, once the prices are
  back, watches them for 10 s before quoting.
  With `MAGICBLOCK_REFERENCE=on` (the mainnet default) it quotes instead around MagicBlock's own
  SOL/USD price inside the rollup, which updates about ten times a second, and pulls when that
  price is more than 3 s old (`docs/deploy.md`).
- **Widen and pull.** The half-spread is at least 15 bps and grows by half the price range
  of the last minute. A NoirWire mark more than 10 bps behind the reference widens it by
  the gap; more than 100 bps behind, or a move of more than 0.5% in 10 s, pulls the quotes
  until it settles.
- **Sizes.** Every level holds `ROLLUP_MAKER_LEVEL_NUSD`. Unset on mainnet, the sizes are
  3 levels of 50 nUSD, a position limit of 250 nUSD, a requote at 6 bps or every 10 s.
  Larger than 500 nUSD a level, 250 nUSD of position, a 15 bps floor or a 30 s requote
  interval stops the start.
- **Loss limits flatten the position.** Losing 3% of the equity the UTC day started with,
  or 5% from the peak (both counted at the worse of the venue's mark and the reference
  price), makes it stop growing and work its position down to flat. It places one
  reduce-only order for the whole position, at most 25 bps through the fresh reference
  price, and replaces it at every requote. It never chases: with a stale or disagreeing
  reference, a mark far from it or a fast move, it pulls the order like any other quote.
  It logs a line that starts with `ALERT`. If an order fails, the loss reaches 6% of the
  day's start or 10% from the peak, or it still holds a position ten minutes after it
  began, it stops quoting altogether (the hard stop below), with another `ALERT`. A
  flattening that works leaves the maker flat and dark: it quotes nothing, so new users
  find an empty book, until an operator resumes it, and the log says so in an `ALERT` line
  when the position reaches flat. The state is kept in `DATA_DIR`, so a restart does not
  reset it, and only an operator ends it. While it still holds a position to flatten, the
  UTC day's starting equity is kept across midnight, so the 6% line does not move. While
  the reference price is down, the limits are counted at the last good reference price
  from the past hour instead of the venue's possibly stale mark; with none that recent
  they are counted at the worse of the mark and the last good price known, and a
  flattening gets three minutes, not ten.
- **Reduce-only markets.** When the program has set the market to reduce-only, the maker
  cancels what it has and holds, placing nothing: the program never rests a reduce-only
  order and refuses a post-only one that is reduce-only, so there is no quote it could
  leave that only shrinks its position. Only a flatten (after a loss limit) still goes
  out, as a crossing reduce-only order. The maker sends no heartbeat meanwhile (see "A
  heartbeat" below), so the outside monitor pages until the market opens again. For
  any other reason the program would refuse its quotes (paused, a stale mark, a tripped
  guard, a dislocation) it sends nothing. A reduce-only order carries no program expiry,
  so the maker's own cancels (at every requote and at a stop of the service) are what
  remove it.
- **Kill switch, two stops.** `npm run kill-switch -- reduce | resume | stop
--confirm-strands-users` (or `node dist/kill-switch.js ...` in the container) writes a
  request into `DATA_DIR` that the maker follows within a second.
  - `reduce` is the soft stop. It pulls its quotes and places none; only a flatten
    reduces the position.
  - `stop` is the hard stop. It cancels everything and quotes nothing, so **users cannot
    close a position until the maker is resumed**. The exchange admin can pause the market
    in the meantime. A restart does not resume it, since the stop is kept in `DATA_DIR`.
    The command refuses to run without `--confirm-strands-users`, and logs an `ALERT` that
    says what it does to users.
  - `resume` starts again with the loss limits counting from the equity then.
- **No liquidator here on mainnet, on purpose.** This service never runs a liquidator on
  mainnet (`LIQUIDATOR_ENABLED=1` is refused at start). Liquidation of under-margined
  seats is the order book repository's keeper, which runs separately and which this
  service does not start. It does watch the keeper's heartbeat file
  (`KEEPER_HEARTBEAT_FILE`): trading is not ready when the keeper has not completed a
  healthy sweep within `KEEPER_HEARTBEAT_MAX_AGE_MS`, and every maker pulls its quotes
  and places none, with one `ALERT` line, until the heartbeat is fresh again (a notice says
  so); only a flatten trades the position down. The first second after a start
  or a wake, before the heartbeat has been read, is reduce-only too, but says nothing. A stopped maker does not stop that keeper, but users
  cannot close against a stopped maker, so a hard stop leaves them to be liquidated or to
  wait.
- **Errors it does not understand.** While sending orders, any failure other than the
  rollup being away makes the maker fall back to the soft stop (an `ALERT` line, quotes
  cancelled and none placed until an operator resumes it). The soft stop sends no orders,
  so it meets no further send errors; one while it is flattening stops it altogether at
  once, since a flattening that cannot place its order is not working. Either lasts until
  an operator resumes it. A failed cancel is tried again on the next tick.
- **An unreadable control file.** A control file that cannot be read holds the maker at the
  soft stop (an `ALERT` line). It stays there after the file parses again, until a newer
  `resume` is written. A hard stop or a flattening already in force is not loosened.
- **A heartbeat.** With `HEALTHCHECK_URL` set, the maker calls that address after a
  requote of both sides, at most once every 15 s (a monitor such as healthchecks.io takes
  five pings a minute per check). It sends none while a loss limit, the kill switch or a
  reduce-only market has it reducing only, so the outside monitor alerts when the calls
  stop: the maker is stopped, reducing, pulled, stuck or the machine is down. **A
  reduce-only market silences the heartbeat on purpose,** so a monitor page while the
  program's market is reduce-only is understood, not ignored: the maker has pulled its
  quotes, as designed, and the calls start again with the
  first full requote after the market opens. A failed call is logged without the address
  and never stops the maker.
- **The position limit counts everything.** The position and a side's resting levels
  together never pass the limit: the level that would is cut to what is left and later ones
  are left out.
- **The edge holds under skew.** No quote sits closer than 15 bps to the reference price,
  even at the full skew, so the side that shrinks the position is still sold at an edge.

The risk rules cover SOL perpetuals only; the service refuses to start the maker on any
other market with them on.

#### The hedge controller

An optional controller keeps the maker's net SOL exposure near flat by trading the offsetting
position on an outside perpetuals venue. It is **off unless `HEDGE_ENABLED=1`**: with it unset
nothing hedge-related runs and the maker behaves exactly as before. It needs the risk rules
(`HOUSE_MAKER_RISK_RULES=1`) and a hedge venue. This repository ships only the venue
interface (`src/hedge/hedge-venue.ts`); the venue itself comes from a module implementing that
interface, supplied separately and kept out of this repository.

- **`HEDGE_VENUE_MODULE`** is the absolute path of that module's JavaScript file. It is required
  with `HEDGE_ENABLED=1` and ignored, never imported, when the hedge is off. A relative path or a
  missing file stops the start. The module's default export is a function
  `createVenue(config: Record<string, string>): Promise<HedgeVenue>`.
- **`HEDGE_VENUE_*`** settings are passed to that function: every environment variable starting
  with `HEDGE_VENUE_`, except `HEDGE_VENUE_MODULE`, with the prefix removed (`HEDGE_VENUE_API_URL`
  arrives as `API_URL`). Their values are never logged; start-up errors name only the keys.
- **Start-up checks.** The service refuses to start if the module cannot be imported, does not
  export the function, returns something that lacks any `HedgeVenue` method, does not declare
  `maxCallMs` (a finite number above 0 and at most 30000: the longest one `placeIoc` or `cancel`
  call stays alive before the module aborts it), or if the venue's `health()` or `rules()` fails
  or returns nothing.

- **What it sends.** Each tick it reads the maker's position and the venue's real position and
  sends at most one immediate-or-cancel order that works the difference toward zero, priced at
  most 20 bps through the reference price. The size is rounded down to the venue's increment.
  The venue's minimum order notional is read from the venue: smaller differences are left alone
  until they add up to one. The hedge position never grows past the hedge account's margin times
  `HEDGE_MAX_LEVERAGE`, and nothing is sent without a trusted reference price.
- **It never trusts an order's answer.** After every order it reads the venue's position again.
  A partial fill is just what is left to hedge on the next tick. An order whose outcome is unknown
  (no answer, or accepted with no change in the position yet) is not sent again for 10 s, and a
  refused one for 5 s.
- **Status the maker reads.** `ok`; `lagging` when the unhedged exposure reaches
  `HEDGE_SOFT_UNHEDGED_NUSD` or the venue has confirmed nothing for `HEDGE_CONFIRM_TIMEOUT_SECONDS`;
  `blind` when the venue cannot be reached (or says it is not trading), the controller has not
  heard from it within that timeout, or the unhedged exposure reaches `HEDGE_HARD_UNHEDGED_NUSD`.
  Before the venue has answered once, the status is `blind`.
  - Lagging: the maker quotes 10 bps wider.
  - Blind: the maker stops growing its position and pulls its quotes, with an
    `ALERT` line; only a flatten reduces the position. Both end by themselves once the venue
    confirms the hedge again.
  - So while the hedge is blind the maker quotes nothing at all. That includes startup: with the hedge enabled, the maker quotes nothing until
    the hedge venue has answered once. This is an intended fail-safe, not a fault. To run the
    maker without the hedge, unset `HEDGE_ENABLED` (or set it to `0`) and restart.
- **The kill switch covers the hedge.** At the soft stop, and while the maker flattens, the
  controller opens no new hedge exposure and only shrinks the hedge as the maker's position
  shrinks. At the hard stop it trades nothing and logs an `ALERT` that the hedge position is
  left as it is and is unmanaged: close it by hand on the venue if it should not stay open.

### Sponsored deposits

A wallet that holds USDC and no SOL can deposit through a transaction whose fee a sponsor
pays. With `DEPOSIT_SPONSOR_SECRET_KEY_FILE` set (mainnet, on the process that serves the
account desk, with `SOLANA_RPC_URL`), the service holds that sponsor key and offers three routes:

- `GET /v2/deposit/terms` answers `{ sponsor, feeAtoms, rentFeeAtoms, minAtoms, maxComputeUnits,
maxMicroLamportsPerCu }`, the three amounts as decimal strings of USDC atoms (six decimals).
  `maxMicroLamportsPerCu` there is `DEPOSIT_SPONSOR_MAX_PRIORITY_LAMPORTS` times 1,000,000.
  `GET /v1/deposit/terms` answers the same with both `maxComputeUnits` and
  `maxMicroLamportsPerCu` at most 50,000, which is what terminal pages from before the wallet
  could set the limit accept; every request is still checked against the real caps.
- `POST /v1/deposit/sponsor` takes `{ owner, transaction }` (base64 legacy transaction, signed
  by the owner first) and answers `{ transaction }`: the same transaction with the sponsor's
  signature added as fee payer. The service **never sends** that transaction; the caller does.
  Before it signs, the service may send one transaction of its own, to make the owner's own
  balance in the rollup (see below).
- `POST /v1/deposit/sponsor-return` takes `{ key, owner?, transaction }`, the deposit key's
  own signed return of its whole USDC balance to a wallet, and answers `{ transaction }` the
  same way.

Within a FUND or a return, the sponsor never pays rent it is not paid for in the same
transaction. The rent it pays unpaid is for making a wallet's own balance in the rollup,
described below. A FUND transaction is the
compute unit limit and price (limit times price within `DEPOSIT_SPONSOR_MAX_PRIORITY_LAMPORTS`), the idempotent creation of the key's USDC account
(which names the key, an ordinary on-curve wallet other than the owner and the sponsor, and so
fixes the account the USDC goes to), a USDC `TransferChecked` of at least
`DEPOSIT_SPONSOR_MIN_ATOMS` from the owner's account to the key's, and a `TransferChecked` to the
sponsor's account of either (a) exactly `DEPOSIT_SPONSOR_FEE_ATOMS`, when the creation is paid by
the owner (a no-op if the account exists; otherwise the owner pays its rent, which makes the owner
a writable signer), or (b) that fee plus `DEPOSIT_SPONSOR_RENT_FEE_ATOMS`, when the creation is
paid by the sponsor. A FUND transaction with no creation is refused: a token account no wallet is
named for cannot be bound. A return is the same two openers, then either (a) one
`TransferChecked` of the key's whole balance to the owner's account, with no fee, or (b) the
owner's account created by the sponsor first, the balance less `DEPOSIT_SPONSOR_RENT_FEE_ATOMS`
sent to the owner's account and that rent fee sent to the sponsor's account (together the whole
balance, with something left for the owner). Anything else is refused with a plain reason (400).
Required signers are exactly the sponsor (fee payer), the owner and, on a FUND, the key, which
signs as the wallet account of the account creation, so a deposit key is only ever bound by
someone who controls it; both signatures must verify over the message. On a return the key signs
as the transfer's authority, as before. A wallet's own assertion
instructions (program `L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95`) may sit anywhere if they add
no signer and do not name the sponsor. The sponsor is never a token authority or a transfer
source, the deposit key is an ordinary on-curve wallet other than the owner and the sponsor,
and version 0 transactions are refused. Before signing, the service simulates the transaction
on mainnet with signature verification off and refuses one that fails, with Solana's reason.

The exchange pays a seat out only into its wallet's own USDC balance in the rollup (the owner's
ephemeral token account), and only while that balance is delegated to the exchange's validator.
Anyone can make that balance for any wallet and delegate it to a validator nobody runs, and the
seat could then never be paid. So before it signs a FUND the sponsor reads the owner's balance on
Solana. Delegated to the deployment's `validator`: nothing more is done. Delegated to another
validator: the FUND is refused (400) with that reason, before anything is promised or written
down. Missing, or delegated to none: the sponsor sends the order book client's transaction that
makes the balance (and the owner's USDC account, should it be gone) and delegates it to the
exchange's validator. The sponsor pays and is the only signer, the owner signs nothing, and the
FUND is signed only once that transaction is confirmed (503 otherwise). It sets a compute unit
limit of 200,000 per instruction, what Solana gives a transaction that sets none, and the FUND's
own compute unit price, lowered when needed so its priority fee stays within
`DEPOSIT_SPONSOR_MAX_PRIORITY_LAMPORTS`. It is the only transaction the service sends. On a
wallet's first deposit it costs the sponsor up to 2,502,750 lamports (about 0.0025 SOL) plus its
priority fee: the base fee, the rent of the balance (515,000), of the delegation record and
metadata (1,228,275, which only an undelegation gives back) and of the owner's USDC account
should it be gone (754,475). The owner pays none of it. A return does not read the balance: its
USDC goes back to a wallet on Solana.

Each signature it gives out is promised its worst case (the base fee of every signature the
transaction requires, the priority fee at the transaction's own limit and price, and the rent of
the account when the transaction makes it) until its blockhash has expired (120 seconds). When
the owner's balance has to be made, the FUND must fit the limits together with that
transaction's worst case (its base fee, the rent it pays and its priority fee), which is written
down as a promise of its own before it is sent and kept should the send fail, since a sent
transaction may still land. The FUND's promise and its key are written down only once that
transaction is confirmed, so a failed one takes none of the wallet's keys. Requests take turns,
and each is simulated again once its turn comes, and a FUND again after that transaction, before
anything is written down for it: one whose blockhash expired meanwhile is refused (400) as too
old, and no return is counted for it. At the default caps a
wallet's first deposit is promised up to 5,272,225 lamports (about 0.0053 SOL), so the default
hourly limit lets 56 of them through. The promises are kept in the file below, so a restart
forgets none of them. It answers 503 while
its SOL less those promises is under `DEPOSIT_SPONSOR_MIN_SOL_LAMPORTS`, and once the promises of the last hour would pass
`DEPOSIT_SPONSOR_HOURLY_LAMPORTS`. It writes down, in `deposit-sponsor.json` under `DATA_DIR` and
before it hands a signature back (a failed write answers 503 and changes nothing), which wallet
each deposit key (named by its USDC account) was made for. A key made for another wallet is
refused, a wallet gets at most `DEPOSIT_SPONSOR_MAX_KEYS_PER_OWNER` keys (the start is refused
above 3, what the quest follows), and `sponsor-return` signs only for a key it wrote down, only to
that wallet, and at most `DEPOSIT_SPONSOR_MAX_RETURNS` times per key. Promises older than an hour
are dropped on every write. Key bindings are never pruned (a return needs them), and grow by at
most what the rate limits and `DEPOSIT_SPONSOR_MAX_KEYS_PER_OWNER` let through. The file, like
every record the quests keep, is flushed to disk, renamed into place and its folder flushed
before a write counts as done.
It also answers 503 while the sponsor has no USDC token account or Solana does not answer, and 429 above `DEPOSIT_SPONSOR_IP_PER_MINUTE`
or `DEPOSIT_SPONSOR_OWNER_PER_MINUTE` per route. With the key file unset all three routes
answer 503. The `maker` and `data` roles refuse the key file.

### Awake and asleep

A hosted rollup endpoint rate-limits a client that never stops asking, so with
`VENUE=rollup` the service only works while somebody wants it to. After its one-time
start-up work (connect, open and fund the bots) it is **asleep**: no bot loops, no reads of
the chain, no websocket to the rollup. Snapshots keep being saved.

- **Wakes** on any request to the public API (markets, tape, candles, stats, deployment, fund)
  and on an open `/v1/stream` socket. `/v1/health` and paths that match no route do not wake it.
  The request that wakes it does not wait: `/v1/markets` reports every market as `warmingUp`
  until the chain is followed again and the loops run.
- **Stays awake** while any stream socket is open, and for `IDLE_AFTER_MS` (10 minutes) after
  the last request. When the last socket closes (the page was closed) it sleeps after
  `IDLE_AFTER_LAST_SOCKET_MS` (15 seconds, enough for a reload), whatever requests came before.
- **Starts asleep**, unless a request arrives while it starts.
- `VENUE=memory` sends nothing outside the process, so it never sleeps.

If the rollup refuses or is away at start-up, the HTTP API still starts and serves what needs
no rollup (tape, candles and stats from the snapshot). `/v1/health` answers 503 with a
`reason`, `/v1/markets`, `/v1/deployment` and the fund routes answer 503, and the start-up
work is retried after 5 s, 10 s, 20 s and so on up to 5 minutes, but only while somebody is
using the service: with nobody around, a refusing host is left alone after the first try.
What a failed try opened is stopped before the next one. The rollup websocket
reconnects on the same schedule, and a loop that keeps failing is asked less often (at most
every 30 s) until it works. Logs say when something starts failing, a summary once a minute
while it goes on, and when it works again.

The fund button with `VENUE=rollup` is two steps, because the user's own key has to sign:

```sh
# 1. The service builds the transaction that opens the account and deposits 5,000 nUSD.
curl -X POST http://localhost:4100/v1/fund/prepare -H 'content-type: application/json' \
  -d '{"owner":"<owner address>","orderKeys":["<key 1>","<key 2>","<key 3>","<key 4>"]}'
# -> { "transaction": "<base64, unsigned>", "expiresAtMs": ..., "amount": "5000.000000" }

# 2. The user signs it with the owner key and sends it back within 45 seconds.
curl -X POST http://localhost:4100/v1/fund/submit -H 'content-type: application/json' \
  -d '{"owner":"<owner address>","transaction":"<base64, signed by the owner>"}'
# -> { "amount": "5000.000000", "reference": "<transaction signature>" }
```

`submit` refuses anything that is not byte for byte the transaction `prepare` built (400),
a request with nothing prepared or prepared too long ago (410), an owner that was funded
before or whose account exists already (409) and too many grants from one IP (429). It
answers 503 `daily limit reached` when the program has opened its daily number of new
seats, and 502 with the endpoint's own status and body when the rollup refuses the
transaction. In every refusal nothing was opened. `scripts/smoke.ts` is a working client
of both steps.

## Configuration

Every variable and its default is in [.env.example](.env.example). The most load-bearing
ones:

| Variable                                        | Default                 | What it does                                                                         |
| ----------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------ |
| `PORT`, `HOST`                                  | `4100`, `0.0.0.0`       | Where the HTTP server listens                                                        |
| `VENUE`                                         | `memory`                | `memory` (in-process engine) or `rollup` (the on-chain program, see above)           |
| `DEV_TRADING`                                   | `0`                     | Set to `1` to register the `/v1/dev/*` routes. Only takes effect with `VENUE=memory` |
| `NETWORK`                                       | `devnet`                | The label every response carries; `mainnet` switches on the mainnet mode (above)     |
| `ALLOWED_ORIGINS`                               | `http://localhost:3000` | Comma-separated CORS allow-list                                                      |
| `DATA_DIR`                                      | `./data`                | Where candles and fund grants are snapshotted                                        |
| `FUND_AMOUNT_NUSD`                              | `5000`                  | One-time grant size                                                                  |
| `FUND_IP_RATE_LIMIT` / `FUND_IP_RATE_WINDOW_MS` | `20` / `3600000`        | Per-IP cap on fund grants                                                            |
| `GATE_INVITES_FILE`                             | none                    | Mainnet, required: the invite list the gate signs for (see "The gate")               |
| `GATE_OPEN`                                     | `off`                   | Mainnet: `on` admits any owner key and needs no invite list; the limits still apply  |
| `GATE_SEATS_PER_DAY`                            | `3`                     | Mainnet: accounts opened a UTC day, always below the program's own limit             |
| `GATE_SEATS_PER_IP_PER_DAY`                     | `1`                     | Mainnet: accounts opened a UTC day for one network address                           |
| `JUPITER_POLL_INTERVAL_MS`                      | `4000`                  | How often every market's price is fetched, in one request                            |
| `HOUSE_MAKER_*`                                 | see file                | Ladder depth, spread, requote thresholds, position limit, skew                       |
| `PUBLISH_PRICE_CURVE`                           | `off`                   | `on` serves the house maker's curve: `GET /curve` and a stream message               |
| `NOISE_TAKER_*`                                 | see file                | How many bot traders, how often, how big                                             |
| `LIQUIDATOR_INTERVAL_MS`, `FUNDING_INTERVAL_MS` | `60000`, `60000`        | Scan/update cadence                                                                  |

## API

Prefix `/v1`. Every price, size and balance in a response is a plain decimal string (never
a float, never a raw `bigint`), scaled from the engine's internal fixed-point integers.

| Route                                                                         | Returns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                                                                 | `{ ok, venue, network, awake }`. With `VENUE=rollup` also `connected`, `pricesFresh`, `botsFunded` and, while it is failing, `reason`. 503 until start-up is done and the bots are funded, and while awake also until `connected` and `pricesFresh`. An asleep service is healthy with stale prices. Never wakes the service                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `GET /markets`                                                                | Per market: id, kind, names, tick, lot, max leverage, mark price, 24h change, 24h volume, open interest, and `warmingUp` (true with `VENUE=rollup` while the service wakes, until it follows the chain again). Also `group` (`crypto`, `stock`, `index` or `metal`), `name` (display name of the base asset), `priceDecimals` (decimals to show a price with, from the tick), `minOrderNotional` (smallest order in quote currency), and `session` (`{ open, nextChangeAtMs, followingChangeAtMs }`: whether the market is in its trading session now, when that next flips, and when it flips again after that, both null for a market that never closes). A market the catalogue does not list reads as `crypto`, named by its base, always open, with a minimum of 1 |
| `GET /deployment`                                                             | `VENUE=rollup` only, public, cacheable. Program id, the URLs a browser should use, exchange and stats addresses, and per market its on-chain id, addresses, token mints, decimals, lot size and tick. No key. Fields: [docs/DESIGN.md](docs/DESIGN.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `GET /tape?market=&limit=`                                                    | Latest fills: price, size, taker side, time, sequence, both tags - never a trader identity. With `VENUE=rollup` `makerTag` and `takerTag` are the chain's 8-byte receipts as big-endian unsigned decimal text                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `GET /candles?market=&interval=1m\|5m\|15m\|1h&limit=`                        | OHLCV candles                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `GET /stats`                                                                  | Orders, fills, volume (user and bot counted separately), traders, latency (median, p99, sample size, where measured), updated at. With `VENUE=rollup` also `botOrdersOutcomeUnknown`: bot orders whose outcome was not known in time, and how many of them settled as executed late or as expired                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /fund` `{ address }`                                                    | `VENUE=memory` only. `{ amount, reference }`; one grant per address, rate limited per IP                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `POST /fund/prepare`, `POST /fund/submit`                                     | `VENUE=rollup` only, not on mainnet. The same grant in two steps, signed by the user (see "Run on the real program")                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `GET /deposit/terms`, `POST /deposit/sponsor`, `POST /deposit/sponsor-return` | Sponsored deposits: the sponsor's terms, and its co-signature as fee payer on a deposit transaction the wallet (or the deposit key, on a return) signed. Never sent by the service; 503 unless `DEPOSIT_SPONSOR_SECRET_KEY_FILE` is set (see "Sponsored deposits")                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `POST /open/prepare`, `POST /open/submit`                                     | `NETWORK=mainnet` only. Opens an account for an invited person, no funds, in two steps signed by the user (see "The gate: who gets an account on mainnet")                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `GET /curve?market=`                                                          | `PUBLISH_PRICE_CURVE=on` only. The house maker's own confirmed resting orders, never anyone else's: `sequence`, `referencePrice`, `asOfMs`, `bids`, `asks` (best first), `reason` (`stood-down`, `paused`, `no-reference-price`, `market-closed`, else null), `stale` (older than `maxAgeMs`: ignore the levels)                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `WS /stream?market=`                                                          | `price`, `fill`, `candle`, `stats` messages for one market (`stats` goes to every subscriber); with `PUBLISH_PRICE_CURVE=on` also `curve`, the fields of `GET /curve` bar `stale`, each time it changes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST /dev/orders`, `/dev/cancel-all`, `GET /dev/trader`                      | Trade against `MemoryVenue` directly. Only registered when `VENUE=memory` and `DEV_TRADING=1`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

## How numbers are labelled

- Every market, tape, candle and stats response carries `network`, and the market, tape and
  candle responses carry `simulated`: `true`, except on `NETWORK=mainnet`, where the data is
  live and it is `false`.
- Bot volume, bot orders and bot fills are counted in their own bucket, never merged with a
  user's. The house maker and noise takers trade as `bot:maker:<market>`, `bot:taker:<n>`
  and `bot:liquidator`; a fill never carries a trader identity at all (only two opaque
  64-bit tags), so bot/user classification for a fill happens server-side against a
  registry of tags this service itself handed out to a bot order.
- A latency figure states where it was measured from (`measuredFrom`).

## Development

| Command            | What it covers                                                                                                                                                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `make test`        | The vitest suite: matching engine, perp margin/funding/liquidation, a 3,000-operation property test, the house maker, candle bucketing, the HTTP API, and the rollup venue's logic without a network (tape tracking, order translation, the fund desk, settings) |
| `make check`       | `eslint`, `tsc --noEmit`, `prettier --check`                                                                                                                                                                                                                     |
| `make build`       | Compiles `src/` to `dist/`                                                                                                                                                                                                                                       |
| `make loadtest`    | Drives `MemoryVenue` with `LOADTEST_TRADERS` concurrent traders for `LOADTEST_SECONDS`, writes `loadtest-reports/latest.{json,md}`                                                                                                                               |
| `make test-rollup` | Starts the local network, sets it up, runs the service on it and asserts prices, fills, the fund flow, the websocket and the bot/user split                                                                                                                      |

`make loadtest VENUE=rollup` sends real orders instead: `LOADTEST_TRADERS` traders, each
opened and funded through a running service's fund routes like any user (raise that
service's `FUND_IP_RATE_LIMIT` for the run), each sending immediate-or-cancel orders for
`LOADTEST_SECONDS`. Every order is its own transaction. The program opens only so many new
seats a day (100 in the local set-up, the service's ten bots included), so the traders are
kept in `data/loadtest-traders.json` and reused by the next run; only the missing ones are
opened. More than about 90 new traders in a day needs the admin to raise `maxSeatsPerDay`
(see [docs/deploy.md](docs/deploy.md)). It needs `DEPLOYMENT_PATH`, takes
`LOADTEST_ARGS="--sim-url ... --rollup-rpc ... --rollup-ws ... --late-ms 1000"`, and writes
`loadtest-reports/latest-rollup.json`: orders sent, results confirmed, expired, fills,
confirmed orders per second, send-to-result median, p95 and p99, and how many orders were
late or expired. It refuses any rollup endpoint that is not this machine unless that exact
endpoint is passed with `--allow-rpc <url>`.

No end-to-end browser tests: this is a backend service, and the suite above (engine,
property, API, websocket) covers its observable behaviour. See [CONTRIBUTING.md](CONTRIBUTING.md)
for the test rules a new change is held to.

## Architecture

`src/engine`, `src/prices`, `src/bots`, `src/data` and `src/config` are plain TypeScript:
none of them import Fastify, so none of their tests need a running server. `src/http` is
the thin Fastify layer around them. `src/app.ts` wires everything together.

```
src/
  engine/      MemoryVenue: the Venue interface, markets, matching, money, perp margin/funding/liquidation,
               the 24 hour volume and price window both venues report from
  prices/      PriceSource port, JupiterPriceSource, the mints each market mirrors
  bots/        HouseMaker, NoiseTaker, Liquidator, FundingUpdater, the seeded RNG
  data/        Tape store, candle aggregator, stats (bot/user split), fund ledger, snapshot persistence
  config/      Environment schema (zod), validated once at start
  scheduling/  The one repeating-task helper every loop runs on: no overlapping runs, failures reported
  rollup/      RollupVenue and its parts: program.ts (the one importer of the client), chain types,
               connections and timeouts, transactions, one market's state, the chain feed,
               tape tracker, bot accounts and order secrets, translation
               between the program's units and the service's, seat sweep, fund desk, settings
  wiring/      What differs between the two venues at start, and the bots' loops
  http/        Fastify server, routes, the websocket hub
  app.ts       Wiring: stores, venue, bots, price source, server
  main.ts      The process lifecycle
```

## Deployment

One Railway service, one replica. The fund ledger and candles live in memory, snapshotted
to a JSON file on `DATA_DIR` on an interval and on shutdown, and reloaded at start so a
restart does not lose them. Configuration is environment variables only; nothing secret is
logged. See [Dockerfile](Dockerfile) for the production image (multi-stage, Node 24,
non-root); the same image runs `VENUE=rollup`. Exact steps, variables and keys for the
devnet deployment: [docs/deploy.md](docs/deploy.md), with `.railway/railway.ts`.

## Licence

Proprietary, all rights reserved. See [LICENSE](LICENSE).
