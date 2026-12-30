import { Keypair, type Connection } from "@solana/web3.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The risk rows the stand-in rollup holds, by market id, over a row that is settled and may act. */
const { NOW, MARKET, OTHER, rows } = vi.hoisted(() => ({
  NOW: 1_000_000,
  MARKET: 9,
  OTHER: 10,
  rows: { byMarket: new Map<number, Record<string, unknown>>() },
}));

vi.mock("@noirwire/orderbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@noirwire/orderbook")>();
  const settled = {
    mark: 150n,
    publishTime: BigInt(NOW - 3),
    maxPriceAge: 30,
    uncoveredShortfall: 0n,
    fundingIndex: 0n,
    session: actual.SESSION.open,
    status: actual.MARKET_STATUS.active,
    oracleHealth: actual.ORACLE_HEALTH.healthy,
    incidentOpen: 0,
    woundDown: 0,
    debtWaits: 0,
    owing: 0,
    settledAt: 0n,
  };
  return {
    ...actual,
    decodeRoot4: () => ({
      perpMask: (1n << BigInt(MARKET)) | (1n << BigInt(OTHER)),
      homePages: 0,
      gates: actual.PROFIT_WAIT | actual.GROUP_CAPS | actual.SIZING,
    }),
    decodeRiskPage: () => ({ page: 1, rows: Array.from({ length: 8 }, () => ({})) }),
    riskRowOf: (_page: unknown, marketId: number) => ({
      ...settled,
      ...rows.byMarket.get(marketId),
    }),
    marketsWithExt: () => [],
    lossSettingsOf: () => ({ profitWait: 0, deadAfter: 3_600 }),
    decodeExchange: () => ({ paused: false }),
    decodeView: () => ({ snapshot: { seat: { collateral: 1_000n, positions: [] } } }),
    viewOverflow: () => ({ overflowCount: 0, position: null }),
  };
});

import { MARKET_STATUS, ORACLE_HEALTH, SESSION } from "@noirwire/orderbook";
import { NextLayoutWithdrawals, OwnSeatCalls } from "../src/rollup/program-next-layout.js";
import type { ProgramTrader } from "../src/rollup/program.js";

const PROGRAM_ID = Keypair.generate().publicKey;
const TOKEN = { mint: Keypair.generate().publicKey.toBase58(), custodyNonce: "7" };

/** A withdrawer's seat on the stand-in rollup: every account reads, and every sync runs. */
const seat = {
  address: Keypair.generate().publicKey.toBase58(),
  account: async () => Buffer.alloc(8),
  clockSeconds: async () => NOW,
  sync: async () => true,
} as unknown as ProgramTrader;

const profitWaits = async (): Promise<boolean> => {
  const withdrawals = new NextLayoutWithdrawals(
    seat,
    new OwnSeatCalls(PROGRAM_ID),
    MARKET,
    TOKEN,
    async () => undefined,
    { solana: {} as Connection, payer: Keypair.generate(), validator: PROGRAM_ID },
  );
  return (await withdrawals.read()).profitWaits;
};

beforeEach(() => {
  rows.byMarket = new Map();
});

describe("the profit wait as a withdrawer reads it", () => {
  it("does not wait on an exchange whose markets are settled and may act", async () => {
    expect(await profitWaits()).toBe(false);
  });

  it("waits while a perpetual market holds a debt that waits on its market", async () => {
    rows.byMarket.set(OTHER, { debtWaits: 1 });

    expect(await profitWaits()).toBe(true);
  });

  it("waits while a market owes a debt and its mark may not act", async () => {
    const mayNotAct: Record<string, unknown>[] = [
      { publishTime: BigInt(NOW - 31) },
      { status: MARKET_STATUS.paused },
      { session: SESSION.closed },
      { woundDown: 1 },
      { mark: 0n },
    ];
    for (const row of mayNotAct) {
      rows.byMarket.set(OTHER, { owing: 1, ...row });

      expect(await profitWaits(), Object.keys(row).join()).toBe(true);
    }
  });

  it("does not wait on a debt a market owes while its mark may act", async () => {
    rows.byMarket.set(OTHER, { owing: 1, publishTime: BigInt(NOW - 30) });

    expect(await profitWaits()).toBe(false);
  });

  it("does not take a mark that is not fresh as a wait while no debt is owed on it", async () => {
    rows.byMarket.set(OTHER, {
      publishTime: BigInt(NOW - 31),
      oracleHealth: ORACLE_HEALTH.healthy,
    });

    expect(await profitWaits()).toBe(false);
  });
});
