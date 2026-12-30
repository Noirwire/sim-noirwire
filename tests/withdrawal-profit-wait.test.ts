import { Keypair, type Connection, type PublicKey } from "@solana/web3.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The risk rows the stand-in rollup holds, by market id, over a row of a crypto market that is
 * settled and may act; the root record's gates, the stamp of the page both markets are on, the
 * seat its view records and the sidecar's bytes, null while the sidecar cannot be read; whether
 * the exchange is paused, and whether its account can be read.
 */
const { NOW, MARKET, OTHER, rows, chain } = vi.hoisted(() => ({
  NOW: 1_000_000,
  MARKET: 9,
  OTHER: 10,
  rows: { byMarket: new Map<number, Record<string, unknown>>() },
  chain: {
    gates: 0,
    wideAt: 0,
    seat: null as number | null,
    collateral: 1_000n,
    sidecar: null as Buffer | null,
    paused: false,
    exchangeReadable: true,
  },
}));

vi.mock("@noirwire/orderbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@noirwire/orderbook")>();
  const settled = {
    kind: actual.MARKET_KIND.perp,
    assetClass: actual.ASSET_CLASS.crypto,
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
      gates: chain.gates,
    }),
    decodeRiskPage: () => ({
      page: 1,
      wideAt: chain.wideAt,
      rows: Array.from({ length: 8 }, () => ({})),
    }),
    riskRowOf: (_page: unknown, marketId: number) => ({
      ...settled,
      ...rows.byMarket.get(marketId),
    }),
    marketsWithExt: () => [],
    lossSettingsOf: () => ({ profitWait: 3_600, deadAfter: 3_600 }),
    decodeExchange: () => ({ paused: chain.paused }),
    decodeView: () => ({
      seat: chain.seat ?? actual.NO_SEAT,
      seatRecorded: chain.seat !== null,
      snapshot: { seat: { collateral: chain.collateral, positions: [] } },
    }),
    viewOverflow: () => ({ overflowCount: 0, position: null }),
  };
});

import {
  ASSET_CLASS,
  GROUP_CAPS,
  GROUP_WAIT,
  MARKET_STATUS,
  ORACLE_HEALTH,
  PROFIT_WAIT,
  SESSION,
  SIDECAR_PREFIX_LEN,
  SIDECAR_ROW_LEN,
  SIZING,
  principalOf,
} from "@noirwire/orderbook";
import { NextLayoutWithdrawals, OwnSeatCalls } from "../src/rollup/program-next-layout.js";
import type { ProgramTrader } from "../src/rollup/program.js";

const PROGRAM_ID = Keypair.generate().publicKey;
const TOKEN = { mint: Keypair.generate().publicKey.toBase58(), custodyNonce: "7" };
const SIDECAR = new OwnSeatCalls(PROGRAM_ID).nextAddresses.sidecar;
const EXCHANGE = new OwnSeatCalls(PROGRAM_ID).addresses.exchange;

/** A withdrawer's seat on the stand-in rollup: every account reads, the sidecar and the exchange as `chain` holds them, and every sync runs. */
const seat = {
  address: Keypair.generate().publicKey.toBase58(),
  account: async (address: PublicKey) => {
    if (address.equals(SIDECAR)) return chain.sidecar;
    if (address.equals(EXCHANGE)) return chain.exchangeReadable ? Buffer.alloc(8) : null;
    return Buffer.alloc(8);
  },
  clockSeconds: async () => NOW,
  sync: async () => true,
} as unknown as ProgramTrader;

const profitWaits = async (): Promise<boolean | null> => {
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
  chain.gates = PROFIT_WAIT | GROUP_CAPS | SIZING;
  chain.wideAt = 0;
  chain.seat = null;
  chain.collateral = 1_000n;
  chain.sidecar = null;
  chain.paused = false;
  chain.exchangeReadable = true;
});

/** The exchange paused, and its account unreadable: neither turns the program's withdrawal holds off. */
const PAUSE_STATES: Record<string, () => void> = {
  "the exchange is paused": () => {
    chain.paused = true;
  },
  "the exchange account cannot be read": () => {
    chain.exchangeReadable = false;
  },
};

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

  it("still waits while the exchange is paused or its account cannot be read", async () => {
    for (const [state, arrange] of Object.entries(PAUSE_STATES)) {
      chain.paused = false;
      chain.exchangeReadable = true;
      arrange();
      rows.byMarket.set(OTHER, { debtWaits: 1 });

      expect(await profitWaits(), state).toBe(true);
    }
  });

  it("does not take a mark that is not fresh as a wait while no debt is owed on it", async () => {
    rows.byMarket.set(OTHER, {
      publishTime: BigInt(NOW - 31),
      oracleHealth: ORACLE_HEALTH.healthy,
    });

    expect(await profitWaits()).toBe(false);
  });
});

describe("the group wait as a withdrawer reads it", () => {
  const SEAT = 3;
  const CRYPTO_BIT = 1 << 0;
  const STOCKS_BIT = 1 << 1;
  /** Where the program keeps a seat's principal and its flags in its sidecar row: the wait bits are flag bits 5 to 7, bit `5 + g` for group `g`. */
  const PRINCIPAL_AT = 116;
  const FLAGS_AT = 122;
  const WAIT_BITS_SHIFT = 5;

  /** The sidecar with seat `SEAT`'s row holding `principal` and the wait bits `bits`. */
  const sidecarOf = (bits: number, principal = 100): Buffer => {
    const data = Buffer.alloc(SIDECAR_PREFIX_LEN + (SEAT + 1) * SIDECAR_ROW_LEN);
    const row = SIDECAR_PREFIX_LEN + SEAT * SIDECAR_ROW_LEN;
    data.writeUInt32LE(principal, row + PRINCIPAL_AT);
    data[row + FLAGS_AT] = bits << WAIT_BITS_SHIFT;
    return data;
  };

  /**
   * Bit 15 open with every gate it needs, a crypto market whose price incident ended 100 seconds
   * ago with no debt or shortfall left, and a stock market that has not settled lately. Every row
   * is healthy and no page is stamped.
   */
  const afterACryptoIncident = (): void => {
    chain.gates = GROUP_WAIT | PROFIT_WAIT | GROUP_CAPS | SIZING;
    chain.wideAt = 0;
    rows.byMarket.set(MARKET, { settledAt: BigInt(NOW - 100) });
    rows.byMarket.set(OTHER, { assetClass: ASSET_CLASS.stock });
  };

  it("lets a flat seat bound only to the stock group take more than its principal out after a crypto incident", async () => {
    afterACryptoIncident();
    chain.seat = SEAT;
    chain.collateral = 110n;
    chain.sidecar = sidecarOf(STOCKS_BIT, 100);
    expect(principalOf(chain.sidecar, SEAT)).toBe(100n);

    expect(await profitWaits()).toBe(false);
  });

  it("holds a seat bound to the group whose wait runs", async () => {
    afterACryptoIncident();
    chain.seat = SEAT;
    chain.sidecar = sidecarOf(CRYPTO_BIT);

    expect(await profitWaits()).toBe(true);
  });

  it("holds every seat while a page's stamp is inside the wait or a perpetual market is unsettled, without its bits", async () => {
    const wide: Record<string, () => void> = {
      "a stamp 100 seconds old": () => {
        chain.wideAt = NOW - 100;
      },
      "a shortfall": () => {
        rows.byMarket.set(OTHER, { assetClass: ASSET_CLASS.stock, uncoveredShortfall: 5n });
      },
      "an open incident": () => {
        rows.byMarket.set(OTHER, { assetClass: ASSET_CLASS.stock, incidentOpen: 1 });
      },
      "a debt that waits on its market": () => {
        rows.byMarket.set(OTHER, { assetClass: ASSET_CLASS.stock, debtWaits: 1 });
      },
    };
    for (const [cause, arrange] of Object.entries(wide)) {
      afterACryptoIncident();
      arrange();

      expect(await profitWaits(), cause).toBe(true);
    }
  });

  it("cannot tell whether a group's wait holds the seat while its bits cannot be read", async () => {
    afterACryptoIncident();

    chain.seat = SEAT;
    chain.sidecar = null;
    expect(await profitWaits(), "the sidecar is sealed").toBeNull();

    chain.seat = null;
    chain.sidecar = sidecarOf(CRYPTO_BIT);
    expect(await profitWaits(), "the view records no seat").toBeNull();
  });

  it("reads the group wait as it is while the exchange is paused or its account cannot be read", async () => {
    for (const [state, arrange] of Object.entries(PAUSE_STATES)) {
      /** A flat seat with 110 of collateral on 100 paid in, after a crypto incident, as `bind` sets it. */
      const readWith = async (bind: () => void): Promise<boolean | null> => {
        rows.byMarket = new Map();
        chain.paused = false;
        chain.exchangeReadable = true;
        afterACryptoIncident();
        chain.seat = SEAT;
        chain.collateral = 110n;
        bind();
        arrange();
        return profitWaits();
      };

      const freshStamp = await readWith(() => {
        chain.wideAt = NOW - 100;
        chain.sidecar = sidecarOf(STOCKS_BIT, 100);
      });
      expect(freshStamp, `${state}, a page stamped 100 seconds ago`).toBe(true);
      const waitingGroup = await readWith(() => {
        chain.sidecar = sidecarOf(CRYPTO_BIT, 100);
      });
      expect(waitingGroup, `${state}, a seat bound to the waiting group`).toBe(true);
      const otherGroup = await readWith(() => {
        chain.sidecar = sidecarOf(STOCKS_BIT, 100);
      });
      expect(otherGroup, `${state}, a seat bound to another group`).toBe(false);
      const sealed = await readWith(() => {
        chain.sidecar = null;
      });
      expect(sealed, `${state}, the sidecar sealed`).toBeNull();
    }
  });

  it("does not wait once every group's wait has passed, without the seat's bits", async () => {
    chain.gates = GROUP_WAIT | PROFIT_WAIT | GROUP_CAPS | SIZING;
    rows.byMarket.set(MARKET, { settledAt: BigInt(NOW - 3_600) });
    chain.wideAt = NOW - 3_600;

    expect(await profitWaits()).toBe(false);
  });
});
