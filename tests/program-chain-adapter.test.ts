import { describe, expect, it } from "vitest";
import { SCALE } from "../src/engine/money.js";
import {
  ChainProgramAdapter,
  equityOf,
  markIsFresh,
  refusalReasonOf,
} from "../src/markets/program-chain-adapter.js";
import type {
  ChainMarketReading,
  ChainPlacement,
  ChainReading,
  ProgramChain,
} from "../src/markets/program-chain.js";

const NOW = 1_000_000;

const market = (overrides: Partial<ChainMarketReading> = {}): ChainMarketReading => ({
  marketId: 0,
  baseLot: 1_000n,
  baseDecimals: 9,
  tick: 10n,
  minSize: 100n,
  minNotional: 5_000_000n,
  maxOpenOrders: 32,
  imBps: 2_000,
  mmBps: 1_000,
  maxPriceAgeSeconds: 30,
  mark: 150n,
  publishTimeSeconds: NOW - 3,
  oracleHealthy: true,
  status: "active",
  session: "open",
  sessionChangedAtSeconds: 0,
  fundingIndex: 0n,
  ...overrides,
});

const reading = (overrides: Partial<ChainReading> = {}): ChainReading => ({
  nowSeconds: NOW,
  exchangePaused: false,
  quoteGuardOk: true,
  showCap: 200_000_000n,
  markets: [market()],
  collateral: 600_000_000n,
  positions: [],
  orders: [],
  ...overrides,
});

class FakeChain implements ProgramChain {
  reads = 0;
  placed: { marketId: number; side: string; price: bigint; size: bigint }[] = [];
  next: ChainPlacement = { kind: "rested", orderSeq: 7n };
  cancelled: [number, bigint][] = [];
  cancelledAll: number[] = [];
  constructor(public current: ChainReading) {}
  read(): Promise<ChainReading> {
    this.reads += 1;
    return Promise.resolve(this.current);
  }
  placeShared(request: { marketId: number; side: "buy" | "sell"; price: bigint; size: bigint }) {
    this.placed.push(request);
    return Promise.resolve(this.next);
  }
  cancel(marketId: number, orderSeq: bigint): Promise<void> {
    this.cancelled.push([marketId, orderSeq]);
    return Promise.resolve();
  }
  cancelAll(marketId: number): Promise<void> {
    this.cancelledAll.push(marketId);
    return Promise.resolve();
  }
}

const viewOf = async (overrides: Partial<ChainMarketReading>, rest: Partial<ChainReading> = {}) => {
  const adapter = new ChainProgramAdapter(
    new FakeChain(reading({ markets: [market(overrides)], ...rest })),
  );
  return (await adapter.readMarkets())[0]!;
};

describe("the program's test of a mark's age", () => {
  it("passes from zero up to the market's limit, inclusive, and no further", () => {
    expect(markIsFresh(NOW, 30, NOW)).toBe(true);
    expect(markIsFresh(NOW - 30, 30, NOW)).toBe(true);
    expect(markIsFresh(NOW - 31, 30, NOW)).toBe(false);
    expect(markIsFresh(NOW + 1, 30, NOW)).toBe(false);
  });

  it("is the freshness the maker is told, with a mark and a healthy feed besides", async () => {
    expect((await viewOf({ publishTimeSeconds: NOW - 30 })).fresh).toBe(true);
    expect((await viewOf({ publishTimeSeconds: NOW - 31 })).fresh).toBe(false);
    expect((await viewOf({ oracleHealthy: false })).fresh).toBe(false);
    const none = await viewOf({ mark: 0n });
    expect(none.fresh).toBe(false);
    expect(none.price).toBeNull();
  });
});

describe("a market as the maker sees it", () => {
  it("is in the maker's units, with the age in milliseconds", async () => {
    const view = await viewOf({});
    expect(view.price).toBe(150n * SCALE);
    expect(view.priceAgeMs).toBe(3_000);
    expect(view.tickSize).toBe(10_000_000n);
    expect(view.lotSize).toBe(1n);
    expect(view.minSize).toBe(100n);
    expect(view.maxOrderNotional).toBe(200_000_000n);
    expect(view.minOrderNotional).toBe(5_000_000n);
    expect(view.initialMarginBps).toBe(2_000);
  });

  it("counts the time since the session opened, and only while it is open", async () => {
    const opened = await viewOf({ sessionChangedAtSeconds: NOW - 120 });
    expect(opened.sinceOpenMs).toBe(120_000);
    expect((await viewOf({})).sinceOpenMs).toBeNull();
    const closed = await viewOf({ session: "closed", sessionChangedAtSeconds: NOW - 120 });
    expect(closed.session).toBe("closed");
    expect(closed.sinceOpenMs).toBeNull();
  });

  it("says why the program takes no new order, apart from the session", async () => {
    expect((await viewOf({})).refusedBecause).toBeNull();
    expect((await viewOf({ status: "paused" })).refusedBecause).toContain("market is paused");
    expect((await viewOf({ status: "reduceOnly" })).refusedBecause).toContain("reduce-only");
    expect((await viewOf({ status: "windingDown" })).refusedBecause).toContain("winding down");
    expect((await viewOf({}, { exchangePaused: true })).refusedBecause).toContain("exchange");
    expect((await viewOf({}, { quoteGuardOk: false })).refusedBecause).toContain("quote guard");
  });

  it("is left out when its lot does not divide a base unit", async () => {
    const adapter = new ChainProgramAdapter(
      new FakeChain(reading({ markets: [market({ baseLot: 3n }), market({ marketId: 1 })] })),
    );
    expect((await adapter.readMarkets()).map((view) => view.marketId)).toEqual([1]);
  });
});

describe("the seat as the maker sees it", () => {
  const held = {
    markets: [market({ fundingIndex: 4n })],
    collateral: 600_000_000n,
    positions: [{ marketId: 0, base: 1_000_000n, quote: -149_000_000n, fundingCheckpoint: 1n }],
    orders: [
      { marketId: 0, orderSeq: 12n, side: "buy" as const, price: 149n, remaining: 500_000n },
    ],
  };

  it("has equity with the unrealised profit and the funding not yet paid", () => {
    expect(equityOf(reading(held))).toBe(600_000_000n + 150_000_000n - 149_000_000n - 3_000_000n);
  });

  it("has its positions and resting orders in the maker's units", async () => {
    const adapter = new ChainProgramAdapter(new FakeChain(reading(held)));
    await adapter.readMarkets();
    const account = await adapter.readAccount();
    expect(account.positions).toEqual([{ marketId: 0, size: SCALE }]);
    expect(account.orders).toEqual([
      { orderId: "12", marketId: 0, side: "buy", price: 149n * SCALE, size: 500_000n },
    ]);
  });

  it("is read from the same reading as the markets in one round", async () => {
    const chain = new FakeChain(reading(held));
    const adapter = new ChainProgramAdapter(chain);
    await Promise.all([adapter.readMarkets(), adapter.readAccount()]);
    expect(chain.reads).toBe(1);
    await adapter.readAccount();
    expect(chain.reads).toBe(2);
  });
});

describe("placing and cancelling", () => {
  const request = { marketId: 0, side: "buy" as const, price: 149n * SCALE, size: 2n * SCALE };

  const ready = async (chain: FakeChain) => {
    const adapter = new ChainProgramAdapter(chain);
    await adapter.readMarkets();
    return adapter;
  };

  it("sends the price in atoms per lot and the size in lots, and returns the order's number", async () => {
    const chain = new FakeChain(reading());
    const adapter = await ready(chain);
    expect(await adapter.placeSharedPostOnly(request)).toEqual({ accepted: true, orderId: "7" });
    expect(chain.placed).toEqual([{ marketId: 0, side: "buy", price: 149n, size: 2_000_000n }]);
  });

  it("refuses a price or size off the lot without sending it", async () => {
    const chain = new FakeChain(reading());
    const adapter = await ready(chain);
    const result = await adapter.placeSharedPostOnly({ ...request, price: 149n * SCALE + 1n });
    expect(result).toEqual({ accepted: false, reason: "bad-grid" });
    expect(chain.placed).toHaveLength(0);
  });

  it("refuses a market it has not read", async () => {
    const adapter = await ready(new FakeChain(reading()));
    expect(await adapter.placeSharedPostOnly({ ...request, marketId: 9 })).toEqual({
      accepted: false,
      reason: "unknown-market",
    });
  });

  it("tells each program refusal apart", () => {
    expect(refusalReasonOf(6038)).toBe("stale-price");
    expect(refusalReasonOf(6220)).toBe("closed-session");
    expect(refusalReasonOf(6263)).toBe("show-cap");
    expect(refusalReasonOf(6035)).toBe("bad-grid");
    expect(refusalReasonOf(6040)).toBe("order-limit");
    expect(refusalReasonOf(6024)).toBe("rejected");
    expect(refusalReasonOf(null)).toBe("rejected");
  });

  it("returns a refusal as a result with the program's own words", async () => {
    const chain = new FakeChain(reading());
    chain.next = { kind: "refused", code: 6038, detail: "StalePrice (6038)" };
    const adapter = await ready(chain);
    expect(await adapter.placeSharedPostOnly(request)).toEqual({
      accepted: false,
      reason: "stale-price",
      detail: "StalePrice (6038)",
    });
    chain.next = { kind: "would-match" };
    expect(await adapter.placeSharedPostOnly(request)).toMatchObject({
      accepted: false,
      reason: "rejected",
    });
  });

  it("lets a failed call throw, which is never a refusal", async () => {
    const chain = new FakeChain(reading());
    chain.placeShared = () => Promise.reject(new Error("outcome unknown"));
    const adapter = await ready(chain);
    await expect(adapter.placeSharedPostOnly(request)).rejects.toThrow("outcome unknown");
  });

  it("cancels one order by its number and all of a market's orders", async () => {
    const chain = new FakeChain(reading());
    const adapter = await ready(chain);
    await adapter.cancel(0, "12");
    await adapter.cancelAll(3);
    expect(chain.cancelled).toEqual([[0, 12n]]);
    expect(chain.cancelledAll).toEqual([3]);
  });
});
