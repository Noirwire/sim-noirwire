import { ROLE, receipt } from "@noirwire/orderbook";
import { type Connection, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { prepareRequest, submitRequest } from "../scripts/fund-client.js";
import { requireAllowedRpc } from "../scripts/rpc-allow-list.js";
import { ManualClock } from "../src/engine/clock.js";
import { MARKETS } from "../src/engine/markets.js";
import { BotOrderSecrets, originOf } from "../src/rollup/bot-orders.js";
import type { ChainFill, ChainMarket, ChainTape } from "../src/rollup/chain-types.js";
import { Session } from "../src/rollup/connections.js";
import { FundDesk, type Funded } from "../src/rollup/fund-desk.js";
import { Program, fillRoles } from "../src/rollup/program.js";
import { publicDeployment } from "../src/rollup/public-deployment.js";
import { SeatSweep, seatRangeOfTarget, seatRangeTarget } from "../src/rollup/seat-sweep.js";
import {
  deployedMarket,
  deployedMarkets,
  loadDeployment,
  loadRollupSettings,
} from "../src/rollup/settings.js";
import { COLLATERAL_TOKEN, deployedToken, simTokenOf } from "../src/rollup/tokens.js";
import { checkSubmitted } from "../src/rollup/submitted-transaction.js";
import { TapeTracker } from "../src/rollup/tape-tracker.js";
import { fetchWithin, within } from "../src/rollup/timeouts.js";
import { ProgramRefused, confirmedWithin } from "../src/rollup/transactions.js";
import { marketUnits, toChainPrice, toChainSize, toSimPrice } from "../src/rollup/units.js";

const fill = (sequence: number, over: Partial<ChainFill> = {}): ChainFill => ({
  sequence: BigInt(sequence),
  price: 150_000n,
  size: 10n,
  timeSeconds: 1_000 + sequence,
  takerSide: "buy",
  makerReceipt: new Uint8Array(8),
  takerReceipt: new Uint8Array(8),
  ...over,
});

const tapeOf = (...sequences: number[]): ChainTape => ({
  lastSequence: BigInt(Math.max(0, ...sequences)),
  fills: sequences.sort((a, b) => b - a).map((sequence) => fill(sequence)),
});

describe("the prepared transaction coming back", () => {
  const gate = Keypair.generate();
  const owner = Keypair.generate();
  const build = (lamports: number): Transaction =>
    new Transaction({
      feePayer: gate.publicKey,
      blockhash: PublicKey.default.toBase58(),
      lastValidBlockHeight: 1,
    }).add(
      SystemProgram.transfer({ fromPubkey: gate.publicKey, toPubkey: owner.publicKey, lamports }),
      SystemProgram.transfer({ fromPubkey: owner.publicKey, toPubkey: gate.publicKey, lamports }),
    );
  const wire = (transaction: Transaction): Uint8Array =>
    transaction.serialize({ requireAllSignatures: false, verifySignatures: false });
  const prepared = build(5).serializeMessage();
  const signedByOwner = (transaction: Transaction): Transaction => {
    transaction.partialSign(owner);
    return transaction;
  };

  it("is accepted when it is the same bytes with the owner's signature", () => {
    const checked = checkSubmitted(prepared, wire(signedByOwner(build(5))), owner.publicKey);
    expect(checked.ok).toBe(true);
  });

  it("is refused when anything in it was changed, even with a valid signature over the change", () => {
    const checked = checkSubmitted(prepared, wire(signedByOwner(build(6))), owner.publicKey);
    expect(checked).toEqual({ ok: false, reason: "not the transaction that was prepared" });
  });

  it("is refused without the owner's signature", () => {
    expect(checkSubmitted(prepared, wire(build(5)), owner.publicKey).ok).toBe(false);
  });

  it("is refused when the owner's signature is somebody else's", () => {
    const forged = build(5);
    forged.addSignature(owner.publicKey, Buffer.alloc(64, 7));
    expect(checkSubmitted(prepared, wire(forged), owner.publicKey)).toEqual({
      ok: false,
      reason: "a signature does not match",
    });
  });

  it("is refused when it is not a transaction at all", () => {
    expect(checkSubmitted(prepared, Uint8Array.of(1, 2, 3), owner.publicKey).ok).toBe(false);
  });
});

describe("following the tape by sequence number", () => {
  const sequences = (fills: ChainFill[]): number[] => fills.map((entry) => Number(entry.sequence));

  it("returns each fill once, oldest first, however often the same tape is read", () => {
    const tracker = new TapeTracker();
    expect(sequences(tracker.take(tapeOf(1, 2, 3)).fills)).toEqual([1, 2, 3]);
    expect(tracker.take(tapeOf(1, 2, 3)).fills).toEqual([]);
    expect(sequences(tracker.take(tapeOf(1, 2, 3, 4)).fills)).toEqual([4]);
  });

  it("reads a new market's first fill, numbered 0, after any number of reads of its empty tape", () => {
    const tracker = new TapeTracker();
    expect(tracker.take(tapeOf())).toEqual({ fills: [], lost: 0n });
    expect(tracker.take(tapeOf())).toEqual({ fills: [], lost: 0n });
    const first = tracker.take(tapeOf(0));
    expect(sequences(first.fills)).toEqual([0]);
    expect(first.lost).toBe(0n);
    expect(tracker.take(tapeOf(0)).fills).toEqual([]);
    expect(sequences(tracker.take(tapeOf(0, 1)).fills)).toEqual([1]);
  });

  it("backfills what a dropped connection skipped from what the tape still holds", () => {
    const tracker = new TapeTracker();
    tracker.take(tapeOf(1, 2, 3, 4, 5));
    const afterReconnect = tracker.take(tapeOf(3, 4, 5, 6, 7, 8, 9));
    expect(sequences(afterReconnect.fills)).toEqual([6, 7, 8, 9]);
    expect(afterReconnect.lost).toBe(0n);
  });

  it("counts the fills that left the ring before they could be read", () => {
    const tracker = new TapeTracker();
    tracker.take(tapeOf(1, 2, 3));
    const late = tracker.take(tapeOf(8, 9, 10));
    expect(sequences(late.fills)).toEqual([8, 9, 10]);
    expect(late.lost).toBe(4n);
  });

  it("ignores an older reading that arrives after a newer one, and repeats nothing after it", () => {
    const tracker = new TapeTracker();
    tracker.take(tapeOf(1, 2, 3, 4, 5));
    expect(tracker.take(tapeOf(1, 2, 3))).toEqual({ fills: [], lost: 0n });
    expect(sequences(tracker.take(tapeOf(1, 2, 3, 4, 5, 6)).fills)).toEqual([6]);
  });
});

describe("telling a bot's fill from a user's by receipt", () => {
  const makerSecret = new Uint8Array(16).fill(1);
  const takerSecret = new Uint8Array(16).fill(2);
  const stranger = new Uint8Array(16).fill(3);
  const printed = (maker: Uint8Array, taker: Uint8Array): ChainFill =>
    fill(7, {
      makerReceipt: receipt(maker, 7n, ROLE.maker),
      takerReceipt: receipt(taker, 7n, ROLE.taker),
    });

  it("counts a fill as bot activity only when both receipts are a bot's", () => {
    const secrets = [makerSecret, takerSecret];
    expect(originOf(fillRoles(printed(makerSecret, takerSecret), secrets))).toBe("bot");
    expect(originOf(fillRoles(printed(makerSecret, stranger), secrets))).toBe("user");
    expect(originOf(fillRoles(printed(stranger, takerSecret), secrets))).toBe("user");
  });

  it("does not recognise a receipt copied onto another fill", () => {
    const copied = fill(8, {
      makerReceipt: receipt(makerSecret, 7n, ROLE.maker),
      takerReceipt: receipt(takerSecret, 7n, ROLE.taker),
    });
    expect(fillRoles(copied, [makerSecret, takerSecret])).toEqual({ maker: false, taker: false });
  });

  it("keeps a cancelled order's secret until the tape was read after the cancel", () => {
    const secrets = new BotOrderSecrets();
    secrets.add("NSOL-PERP", "bot:maker:NSOL-PERP", makerSecret);
    secrets.add("NSOL-PERP", "bot:taker:0", takerSecret);
    secrets.retireAll("NSOL-PERP", "bot:maker:NSOL-PERP", 50_000);

    secrets.forgetEndedBefore("NSOL-PERP", 55_000);
    expect(secrets.of("NSOL-PERP")).toEqual([makerSecret, takerSecret]);

    secrets.forgetEndedBefore("NSOL-PERP", 61_000);
    expect(secrets.of("NSOL-PERP")).toEqual([takerSecret]);
  });
});

describe("the liquidator's blind sweep", () => {
  it("walks the seats a range at a time and wraps at the exchange's seat capacity", () => {
    const sweep = new SeatSweep(2, () => 6);
    expect(sweep.next(3)).toEqual({ start: 2, count: 3 });
    expect(sweep.next(3)).toEqual({ start: 5, count: 1 });
    expect(sweep.next(3)).toEqual({ start: 2, count: 3 });
  });

  it("reaches further once the ledger grows, and sweeps nothing while the capacity is unknown", () => {
    let capacity: number | null = null;
    const sweep = new SeatSweep(2, () => capacity);
    expect(sweep.next(4)).toBeNull();
    capacity = 4;
    expect(sweep.next(4)).toEqual({ start: 2, count: 2 });
    capacity = 2_048;
    expect(sweep.next(4)).toEqual({ start: 4, count: 4 });
  });

  it("carries on from the seat a sweep stopped at, never before the first trader seat", () => {
    const sweep = new SeatSweep(2, () => 100);
    sweep.next(10);
    sweep.resumeAt(7);
    expect(sweep.next(2)).toEqual({ start: 7, count: 2 });
    sweep.resumeAt(0);
    expect(sweep.next(2)).toEqual({ start: 2, count: 2 });
  });

  it("names a range as a target and reads it back", () => {
    expect(seatRangeOfTarget(seatRangeTarget({ start: 258, count: 256 }))).toEqual({
      start: 258,
      count: 256,
    });
    expect(seatRangeOfTarget("bot:maker")).toBeNull();
    expect(seatRangeOfTarget("seats:5")).toBeNull();
    expect(seatRangeOfTarget("seats:5:0")).toBeNull();
  });
});

describe("a network that fails and hangs", () => {
  const hangingTransport: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    });

  it("gives up a request that is never answered, instead of waiting on it forever", async () => {
    const startedAt = Date.now();
    await expect(fetchWithin(50, hangingTransport)("http://rollup.example")).rejects.toThrow();
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("gives up any call that does not settle in its time", async () => {
    await expect(within(new Promise(() => {}), 30, "signing in")).rejects.toThrow("signing in");
    await expect(within(Promise.resolve(7), 30, "a read")).resolves.toBe(7);
  });

  it("gives up waiting for a transaction that never shows as executed", async () => {
    const neverExecuted = {
      getSignatureStatus: async () => ({ value: null }),
    } as unknown as Connection;
    await expect(confirmedWithin(neverExecuted, "signature", 250)).rejects.toThrow("not confirmed");
  });

  it("signs in afresh after a failure on the wire, and keeps the connection after the program's own refusal", async () => {
    let signIns = 0;
    const session = new Session(async () => {
      signIns += 1;
      return { id: signIns } as unknown as Connection;
    });
    const idOf = (connection: Connection) => (connection as unknown as { id: number }).id;

    expect(await session.use(async (connection) => idOf(connection))).toBe(1);
    await expect(
      session.use(async () => {
        throw new Error("fetch failed");
      }),
    ).rejects.toThrow("fetch failed");
    expect(await session.use(async (connection) => idOf(connection))).toBe(2);

    await expect(
      session.use(async () => {
        throw new ProgramRefused({ InstructionError: [0, { Custom: 6038 }] });
      }),
    ).rejects.toThrow();
    expect(await session.use(async (connection) => idOf(connection))).toBe(2);
  });

  it("tries to sign in again after a sign-in that failed", async () => {
    let attempts = 0;
    const session = new Session(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("401 Unauthorized");
      return {} as Connection;
    });
    await expect(session.connection()).rejects.toThrow("401");
    await expect(session.connection()).resolves.toBeDefined();
  });
});

describe("the funding desk when the transaction does not go through", () => {
  const gate = Keypair.generate();
  const faucet = Keypair.generate();
  const submitWith = async (network: {
    send(): Promise<string>;
    err?: unknown;
  }): Promise<Funded> => {
    const connection = {
      rpcEndpoint: "https://rollup.example/?token=secret",
      getLatestBlockhash: async () => ({
        blockhash: PublicKey.default.toBase58(),
        lastValidBlockHeight: 1,
      }),
      sendRawTransaction: () => network.send(),
      getSignatureStatus: async () => ({
        value: { confirmationStatus: "confirmed", err: network.err ?? null },
      }),
    } as unknown as Connection;
    const desk = new FundDesk({
      program: new Program(Keypair.generate().publicKey.toBase58()),
      session: Session.of(connection),
      gate,
      faucet,
      token: { mint: Keypair.generate().publicKey.toBase58(), custodyNonce: "7" },
      amountAtoms: 5_000_000_000n,
      exchange: () => null,
      clock: new ManualClock(1_000),
      onError: () => {},
    });
    const owner = Keypair.generate();
    const request = prepareRequest(owner);
    const prepared = await desk.prepare(request.owner, request.orderKeys);
    if (!prepared.ok) throw new Error("prepare failed");
    return desk.submit(request.owner, submitRequest(owner, prepared.transaction).transaction);
  };

  it("says the daily limit is reached when the program refuses a new seat for that reason", async () => {
    const funded = await submitWith({
      send: async () => "signature",
      err: { InstructionError: [0, { Custom: 6137 }] },
    });
    expect(funded).toMatchObject({ ok: false, status: 503 });
    expect(funded.ok ? "" : funded.reason).toContain("daily limit reached");
  });

  it("passes on the endpoint's own status and body when it refuses the deposit, without the sign-in token", async () => {
    const funded = await submitWith({
      send: async () => {
        throw new Error('403 Forbidden: {"error":"Access denied"}');
      },
    });
    expect(funded).toMatchObject({ ok: false, status: 502 });
    const reason = funded.ok ? "" : funded.reason;
    expect(reason).toContain('403 Forbidden: {"error":"Access denied"}');
    expect(reason).not.toContain("secret");
  });

  it("names the cause of a refused opening in plain words, as a 503 and not as an account that exists", async () => {
    const causes: [number, string][] = [
      [6030, "the exchange is paused"],
      [6013, "the exchange has no free seat left"],
      [6103, "the exchange does not list this gate"],
      [6106, "the payment for the new account is below the rent it needs"],
    ];
    for (const [code, cause] of causes) {
      const funded = await submitWith({
        send: async () => "signature",
        err: { InstructionError: [0, { Custom: code }] },
      });
      expect(funded).toEqual({
        ok: false,
        status: 503,
        reason: `${cause}: no account can be opened right now. Nothing was opened.`,
      });
    }
  });

  it("names any other refusal by the program", async () => {
    const funded = await submitWith({
      send: async () => "signature",
      err: { InstructionError: [0, { Custom: 6003 }] },
    });
    expect(funded).toEqual({
      ok: false,
      status: 503,
      reason: "the exchange refused the opening: InvalidMarketParams. Nothing was opened.",
    });
  });

  it("keeps the 409 for a seat or account that is there already", async () => {
    for (const code of [6014, 6113]) {
      const funded = await submitWith({
        send: async () => "signature",
        err: { InstructionError: [0, { Custom: code }] },
      });
      expect(funded).toMatchObject({ ok: false, status: 409 });
    }
  });

  it("names a refusal without a program error number", async () => {
    const funded = await submitWith({
      send: async () => "signature",
      err: "InsufficientFundsForFee",
    });
    expect(funded).toEqual({
      ok: false,
      status: 503,
      reason: "the exchange refused the opening: unnamed program error. Nothing was opened.",
    });
  });
});

describe("the load test's allow-list", () => {
  it("lets this machine through and refuses any other endpoint that was not named", () => {
    expect(() =>
      requireAllowedRpc(["http://127.0.0.1:6699", "ws://localhost:6700"], []),
    ).not.toThrow();
    expect(() => requireAllowedRpc(["https://devnet-tee.magicblock.app"], [])).toThrow(
      /allow-list/,
    );
  });

  it("lets a named endpoint through and still refuses its neighbour", () => {
    const allowed = ["https://devnet-tee.magicblock.app"];
    expect(() => requireAllowedRpc(["https://devnet-tee.magicblock.app/"], allowed)).not.toThrow();
    expect(() => requireAllowedRpc(["https://api.mainnet-beta.solana.com"], allowed)).toThrow();
  });
});

describe("units between the service and the program", () => {
  const sol = marketUnits(1_000_000n, 9);

  it("turns a price per lot into a price per whole unit and back", () => {
    expect(toSimPrice(sol, 150_000n)).toBe(150_000_000n);
    expect(toChainPrice(sol, 150_000_000n)).toBe(150_000n);
  });

  it("refuses a size that is not a whole number of lots", () => {
    expect(toChainSize(sol, 5_000n)).toBe(5n);
    expect(toChainSize(sol, 5_500n)).toBeNull();
  });
});

describe("the public deployment description", () => {
  const address = () => Keypair.generate().publicKey.toBase58();
  const roles = { gate: address(), oracle: address(), faucet: address() };
  const deployment = {
    network: "localnet",
    programId: address(),
    ...roles,
    depositUrl: "http://internal-rollup:7799",
    tokens: [
      { index: 0, symbol: "nUSD", decimals: 6, mint: address(), custodyNonce: "11" },
      { index: 1, symbol: "nSOL", decimals: 9, mint: address(), custodyNonce: "12" },
    ],
    markets: [
      { id: 0, symbol: "NSOL-PERP", kind: "perp" as const, baseDecimals: 9 },
      { id: 2, symbol: "NSOL-NUSD", kind: "spot" as const, baseDecimals: 9 },
    ],
  };
  const chainMarket = (
    marketId: number,
    kind: "perp" | "spot",
    baseToken: number,
  ): ChainMarket => ({
    marketId,
    kind,
    tick: 100n,
    baseLot: 1_000_000n,
    minNotional: 1_000_000n,
    bandBps: 400,
    initialMarginBps: 1_000,
    maxMoveBps: 250,
    maxPriceAgeSeconds: 10,
    fundingIntervalSeconds: 60,
    baseToken,
    quoteToken: 0,
    positionCap: 1_000_000n,
    status: "active",
    oracleHealth: "healthy",
  });
  const addresses = () => ({
    exchange: "exchange-address",
    stats: "stats-address",
    market: address(),
    tape: address(),
    priceFeed: address(),
  });
  const described = publicDeployment(
    deployment,
    {
      solanaRpcUrl: "https://solana.example",
      rollupRpcUrl: "https://rollup.example",
      rollupWsUrl: "wss://rollup.example",
    },
    [
      { chain: chainMarket(0, "perp", 0), symbol: "NSOL-PERP", addresses: addresses() },
      { chain: chainMarket(2, "spot", 1), symbol: "NSOL-NUSD", addresses: addresses() },
    ],
  );

  it("says how an owner approves opening an account: a transaction unless told otherwise", () => {
    const withAuth = (ownerAuth?: "message" | "transaction") =>
      publicDeployment(
        deployment,
        { solanaRpcUrl: "a", rollupRpcUrl: "b", rollupWsUrl: "c" },
        [{ chain: chainMarket(0, "perp", 0), symbol: "NSOL-PERP", addresses: addresses() }],
        ownerAuth,
      );

    expect(described.ownerAuth).toBe("transaction");
    expect(withAuth("message").ownerAuth).toBe("message");
    expect(withAuth("transaction").ownerAuth).toBe("transaction");
  });

  it("names the gate, the oracle, the faucet and the service's own deposit URL nowhere", () => {
    const text = JSON.stringify(described);
    for (const hidden of [...Object.values(roles), deployment.depositUrl]) {
      expect(text).not.toContain(hidden);
    }
  });

  it("gives a spot market both token mints and a perpetual only its quote", () => {
    const [perp, spot] = described.markets;
    expect(perp).toMatchObject({ marketId: 0, baseToken: null, lotSize: "1000000", tick: "100" });
    expect(perp!.quoteToken.mint).toBe(deployment.tokens[0]!.mint);
    expect(spot!.baseToken).toEqual({
      symbol: "nSOL",
      mint: deployment.tokens[1]!.mint,
      decimals: 9,
    });
  });
});

describe("the rollup settings", () => {
  const key = () => Keypair.generate();
  const gate = key();
  const faucet = key();
  const secret = (pair: Keypair) => JSON.stringify(Array.from(pair.secretKey));
  const described = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      network: "localnet",
      programId: key().publicKey.toBase58(),
      gate: gate.publicKey.toBase58(),
      faucet: faucet.publicKey.toBase58(),
      tokens: [],
      depositUrl: "http://127.0.0.1:7799",
      markets: [{ id: 0, symbol: "NSOL-PERP", kind: "perp", baseDecimals: 9 }],
      ...over,
    });
  const env = (over: Record<string, string | undefined> = {}) => ({
    SOLANA_RPC_URL: "http://127.0.0.1:8899",
    ROLLUP_RPC_URL: "http://127.0.0.1:6699",
    ROLLUP_WS_URL: "ws://127.0.0.1:6700",
    DEPLOYMENT_JSON: described(),
    GATE_SECRET_KEY: secret(gate),
    FAUCET_SECRET_KEY: secret(faucet),
    BOT_TRADER_SEEDS: `${"11".repeat(32)},${"22".repeat(32)}`,
    ...over,
  });
  const settingsOf = (values: ReturnType<typeof env>, bots: number) =>
    loadRollupSettings(values, loadDeployment(values), bots);

  it("names what is missing and refuses to start", () => {
    expect(() => settingsOf(env({ GATE_SECRET_KEY: undefined }), 2)).toThrow("GATE_SECRET_KEY");
    expect(() => settingsOf(env({ FAUCET_SECRET_KEY: undefined }), 2)).toThrow("FAUCET_SECRET_KEY");
  });

  it("refuses a key that is not the one the deployment names, without echoing it", () => {
    const wrong = secret(key());
    let message = "";
    try {
      settingsOf(env({ GATE_SECRET_KEY: wrong }), 2);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("gate");
    expect(message).not.toContain(wrong.slice(0, 12));
  });

  it("refuses fewer seeds than bots", () => {
    expect(() => settingsOf(env(), 3)).toThrow("BOT_TRADER_SEEDS");
  });

  it("gives each bot its own owner key from its own seed", () => {
    const settings = settingsOf(env(), 2);
    expect(settings.botOwners[0]!.publicKey.equals(settings.botOwners[1]!.publicKey)).toBe(false);
  });

  it("needs no faucet key on a deployment without a faucet, and then holds none", () => {
    const values = env({
      DEPLOYMENT_JSON: described({ faucet: undefined }),
      FAUCET_SECRET_KEY: undefined,
    });
    expect(settingsOf(values, 2).faucet).toBeNull();
  });

  it("follows the markets the deployment has, under a test network's symbol or the mainnet profile's", () => {
    const testNetwork = loadDeployment(env());
    expect(deployedMarkets(testNetwork, MARKETS).map((market) => market.id)).toEqual(["NSOL-PERP"]);
    const mainnetProfile = loadDeployment({
      DEPLOYMENT_JSON: described({
        markets: [{ id: 0, symbol: "SOL-PERP", kind: "perp", baseDecimals: 9 }],
      }),
    });
    expect(deployedMarket(mainnetProfile, "NSOL-PERP").id).toBe(0);
    expect(() => deployedMarket(mainnetProfile, "NSOL-NUSD")).toThrow("NSOL-NUSD");
    expect(() =>
      deployedMarkets(loadDeployment({ DEPLOYMENT_JSON: described({ markets: [] }) }), MARKETS),
    ).toThrow("none of the markets");
  });

  it("takes the mainnet profile's USDC as this service's collateral token", () => {
    const deployment = loadDeployment({
      DEPLOYMENT_JSON: described({
        tokens: [
          {
            index: 0,
            symbol: "USDC",
            decimals: 6,
            mint: key().publicKey.toBase58(),
            custodyNonce: "9",
          },
        ],
      }),
    });
    expect(deployedToken(deployment, COLLATERAL_TOKEN)?.index).toBe(0);
    expect(simTokenOf("USDC")).toBe(COLLATERAL_TOKEN);
  });

  it("refuses a token without the custody nonce every deposit names", () => {
    expect(() =>
      loadDeployment({
        DEPLOYMENT_JSON: described({
          tokens: [{ index: 0, symbol: "nUSD", decimals: 6, mint: key().publicKey.toBase58() }],
        }),
      }),
    ).toThrow();
  });
});
