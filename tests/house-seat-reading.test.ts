import { Keypair, PublicKey } from "@solana/web3.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const NOW = 1_000_000;

interface Held {
  marketId: number;
  base: bigint;
  quote: bigint;
  fundingCheckpoint: bigint;
}

/** The house seat's view as the stand-in rollup holds it, and the market its last sync was on. */
const chain = vi.hoisted(() => ({
  perpMask: 0n,
  marks: new Map<number, bigint>(),
  collateral: 0n,
  inline: [] as Held[],
  pooled: new Map<number, Held>(),
  synced: -1,
  syncs: [] as number[],
  rowStatus: "active" as "active" | "paused",
  /** The settlement price in the extension of every market; 0 while none is wound down. */
  windPrice: 0n,
  /** What changes on the chain between one sync and the next. */
  afterSync: (_marketId: number) => {},
}));

vi.mock("@noirwire/orderbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@noirwire/orderbook")>();
  return {
    ...actual,
    decodeRoot4: () => ({ perpMask: chain.perpMask, homePages: 0, gates: 0, houseSeat: 4 }),
    decodeRiskPage: () => ({ page: 0, rows: Array.from({ length: 8 }, () => ({})) }),
    riskRowOf: (_page: unknown, marketId: number) => ({
      imBps: 2_000,
      mmBps: 1_000,
      maxPriceAge: 30,
      mark: chain.marks.get(marketId) ?? 0n,
      publishTime: BigInt(NOW - 3),
      oracleHealth: actual.ORACLE_HEALTH.healthy,
      status:
        chain.rowStatus === "paused" ? actual.MARKET_STATUS.paused : actual.MARKET_STATUS.active,
      session: actual.SESSION.open,
      sessionChangedAt: 0n,
      fundingIndex: 0n,
    }),
    marketsWithExt: () => [],
    decodeMarketExt: () => ({ windDown: { price: chain.windPrice, shortLots: 0n } }),
    decodeExchange: () => ({
      paused: false,
      quote: { account: PublicKey.default, okUntil: 0n },
      layout: actual.EXCHANGE_LAYOUT_NEXT,
    }),
    decodeSharedBudget: () => ({ showCap: 200_000_000n }),
    decodeMarket: () => ({
      params: {
        baseLot: 1_000n,
        baseToken: 0,
        tick: 10n,
        minSize: 100n,
        minNotional: 5_000_000n,
        maxOpenOrders: 32,
      },
    }),
    decodeView: () => ({
      seat: 4,
      seatRecorded: true,
      snapshot: {
        marketId: chain.synced,
        seat: { collateral: chain.collateral, positions: chain.inline },
        orders: [],
      },
    }),
    viewOverflow: () => ({
      overflowCount: chain.pooled.size,
      position: chain.pooled.get(chain.synced) ?? null,
    }),
  };
});

import { ChainProgramAdapter } from "../src/markets/program-chain-adapter.js";
import { NextLayoutChain, SharedMakerCalls } from "../src/rollup/program-next-layout.js";
import type { ProgramTrader } from "../src/rollup/program.js";

const PROGRAM_ID = Keypair.generate().publicKey;
const CONFIGURED = 0;
const DROPPED = 1;

/** A house seat on the stand-in rollup: every account is readable, and each sync moves its view to that market. */
const houseSeat = {
  address: Keypair.generate().publicKey.toBase58(),
  account: async () => Buffer.alloc(8),
  clockSeconds: async () => NOW,
  sync: async (marketId: number) => {
    chain.synced = marketId;
    chain.syncs.push(marketId);
    chain.afterSync(marketId);
    return true;
  },
} as unknown as ProgramTrader;

const seatOf = (marketIds: number[]) =>
  new ChainProgramAdapter(
    new NextLayoutChain(
      { trader: houseSeat, programId: PROGRAM_ID, marketIds, decimalsOfToken: () => 9 },
      new SharedMakerCalls(PROGRAM_ID),
    ),
  );

const position = (marketId: number, base: bigint, quote: bigint) => ({
  marketId,
  base,
  quote,
  fundingCheckpoint: 0n,
});

beforeEach(() => {
  chain.perpMask = 0b11n;
  chain.marks = new Map([
    [CONFIGURED, 150n],
    [DROPPED, 200n],
  ]);
  chain.collateral = 600_000_000n;
  chain.inline = [];
  chain.pooled = new Map();
  chain.synced = -1;
  chain.syncs = [];
  chain.rowStatus = "active";
  chain.windPrice = 0n;
  chain.afterSync = () => {};
});

describe("the house seat's equity on the next layout", () => {
  it("counts a position in a slot on a market the maker no longer quotes, as the program does", async () => {
    chain.inline = [position(DROPPED, 5_000n, -900_000n)];
    const adapter = seatOf([CONFIGURED]);

    const markets = await adapter.readMarkets();
    const account = await adapter.readAccount();

    expect(account.equity).toBe(600_000_000n + 5_000n * 200n - 900_000n);
    expect(markets.map((view) => view.marketId)).toEqual([CONFIGURED, DROPPED]);
    expect(account.positions.map((held) => held.marketId)).toEqual([DROPPED]);
  });

  it("finds a position in the pool on such a market by syncing the markets it does not quote", async () => {
    chain.pooled = new Map([[DROPPED, position(DROPPED, -2_000n, 500_000n)]]);
    const adapter = seatOf([CONFIGURED]);

    await adapter.readMarkets();
    const account = await adapter.readAccount();

    expect(chain.syncs).toEqual([CONFIGURED, DROPPED]);
    expect(account.equity).toBe(600_000_000n - 2_000n * 200n + 500_000n);
  });

  it("syncs only the markets it quotes while every pooled position is on one of them", async () => {
    chain.inline = [position(DROPPED, 5_000n, -900_000n)];
    chain.pooled = new Map([[CONFIGURED, position(CONFIGURED, 1_000n, -100_000n)]]);
    const adapter = seatOf([CONFIGURED]);

    await adapter.readMarkets();
    await adapter.readAccount();

    expect(chain.syncs).toEqual([CONFIGURED]);
  });

  it("leaves out a market the seat holds nothing on and the maker does not quote", async () => {
    const markets = await seatOf([CONFIGURED]).readMarkets();

    expect(markets.map((view) => view.marketId)).toEqual([CONFIGURED]);
  });

  it("keeps no position a later sync shows closed", async () => {
    chain.inline = [position(CONFIGURED, 1_000n, -100_000n)];
    chain.afterSync = (marketId) => {
      if (marketId === DROPPED) chain.inline = [];
    };
    const adapter = seatOf([CONFIGURED, DROPPED]);

    await adapter.readMarkets();
    const account = await adapter.readAccount();

    expect(account.positions).toEqual([]);
    expect(account.equity).toBe(600_000_000n);
  });
});

describe("a market the exchange is winding down, on the next layout", () => {
  const statusOf = async (): Promise<string> => {
    const markets = await seatOf([CONFIGURED]).readMarkets();
    return markets[0]!.refusedBecause ?? "takes orders";
  };

  it("is read as winding down once its extension holds a settlement price", async () => {
    chain.rowStatus = "paused";
    chain.windPrice = 150n;

    expect(await statusOf()).toContain("winding down");
  });

  it("is only paused while its extension holds no settlement price", async () => {
    chain.rowStatus = "paused";

    expect(await statusOf()).toContain("paused");
  });

  it("reads no extension for a market that is not paused", async () => {
    chain.windPrice = 150n;

    expect(await statusOf()).toBe("takes orders");
  });
});
