import { describe, expect, it } from "vitest";
import { MARKETS } from "../src/engine/markets.js";
import { MARKET_CATALOGUE } from "../src/markets/catalogue.js";
import { enabledMarkets } from "../src/markets/enabled-markets.js";

/** A recent price per whole base unit, in dollars. */
const REFERENCE_PRICE: Record<string, number> = {
  SOL: 125,
  BTC: 88_000,
  ETH: 2_950,
  HYPE: 25,
  NVDA: 180,
  TSLA: 480,
  AAPL: 270,
  GME: 22,
  SPYx: 685,
  XAU: 4_350,
  XAG: 68,
};

const MAX_PRICE = 2 ** 35;
const MAX_OPEN_INTEREST_CAP = 2 ** 17;
const PRICE_HEADROOM = 100;
const SIZE_SCALE = 1_000_000;
const MINIMUM_ORDER_USD = 1;
const FUND_USD = 500;
const GAP = 0.2;

const priceOf = (symbol: string) => REFERENCE_PRICE[symbol]!;
const lotUsd = (symbol: string, price = priceOf(symbol)) =>
  (price * Number(MARKET_CATALOGUE.find((m) => m.symbol === symbol)!.trading.lotSize)) / SIZE_SCALE;
const tickBps = (symbol: string, price = priceOf(symbol)) => {
  const { tickSize } = MARKET_CATALOGUE.find((m) => m.symbol === symbol)!.trading;
  return ((Number(tickSize) / SIZE_SCALE) * 10_000) / price;
};

describe("the trading parameters of each market", () => {
  it("has a reference price for every market", () => {
    expect(Object.keys(REFERENCE_PRICE).sort()).toEqual(
      MARKET_CATALOGUE.map((m) => m.symbol).sort(),
    );
  });

  it("maps a minimum order to a whole number of lots with under 5% rounding", () => {
    for (const { symbol } of MARKET_CATALOGUE) {
      const lots = MINIMUM_ORDER_USD / lotUsd(symbol);
      expect(lots, symbol).toBeGreaterThanOrEqual(1);
      const rounded = Math.floor(lots);
      expect((lots - rounded) / lots, symbol).toBeLessThan(0.05);
    }
  });

  it("keeps the tick between 0.5 and 2 basis points of price, and never above 5", () => {
    for (const { symbol } of MARKET_CATALOGUE) {
      expect(tickBps(symbol), symbol).toBeGreaterThanOrEqual(0.5);
      expect(tickBps(symbol), symbol).toBeLessThanOrEqual(2);
    }
  });

  it("has a tick and a lot that make a whole number of quote atoms per lot", () => {
    for (const { symbol, trading } of MARKET_CATALOGUE) {
      expect(1_000_000n % trading.lotSize, symbol).toBe(0n);
      const lotsPerUnit = 1_000_000n / trading.lotSize;
      expect(trading.tickSize % lotsPerUnit, symbol).toBe(0n);
    }
  });

  it("holds a price 100 times the reference inside the program's price limit", () => {
    for (const { symbol } of MARKET_CATALOGUE) {
      const atomsPerLot = lotUsd(symbol, priceOf(symbol) * PRICE_HEADROOM) * 1_000_000;
      expect(atomsPerLot, symbol).toBeLessThanOrEqual(MAX_PRICE);
    }
  });

  it("holds the caps inside the program's open interest limit, with a position cap no higher", () => {
    for (const { symbol, trading } of MARKET_CATALOGUE) {
      expect(trading.openInterestCapLots, symbol).toBeLessThanOrEqual(MAX_OPEN_INTEREST_CAP);
      expect(trading.positionCapLots, symbol).toBeGreaterThan(0n);
      expect(trading.positionCapLots, symbol).toBeLessThanOrEqual(trading.openInterestCapLots);
      const worstNotional =
        Number(trading.openInterestCapLots) * lotUsd(symbol, priceOf(symbol) * 100);
      expect(worstNotional * 1_000_000, symbol).toBeLessThan(2 ** 62 / 4);
    }
  });

  it("keeps each lot no finer than six decimals of a unit", () => {
    for (const { symbol, trading } of MARKET_CATALOGUE) {
      expect(trading.lotSize, symbol).toBeGreaterThanOrEqual(1n);
    }
  });

  it("sizes the caps so a 20% gap on every market stays within the insurance fund", () => {
    const penalty = 0.01;
    const total = MARKET_CATALOGUE.reduce(
      (sum, { symbol, trading }) =>
        sum + Number(trading.openInterestCapLots) * lotUsd(symbol) * (GAP - penalty),
      0,
    );
    expect(total).toBeLessThanOrEqual(FUND_USD);
  });

  it("sizes the caps tighter for stocks, the index and metals than for crypto", () => {
    const notional = (symbol: string) =>
      Number(MARKET_CATALOGUE.find((m) => m.symbol === symbol)!.trading.openInterestCapLots) *
      lotUsd(symbol);
    const crypto = Math.min(...["SOL", "BTC", "ETH"].map(notional));
    for (const symbol of ["NVDA", "TSLA", "AAPL", "GME", "SPYx", "XAU", "XAG"]) {
      expect(notional(symbol), symbol).toBeLessThan(crypto);
    }
  });

  it("asks 20% initial and 10% maintenance margin with the fees and staleness of SOL", () => {
    const sol = MARKET_CATALOGUE[0]!.trading;
    for (const { trading } of MARKET_CATALOGUE) {
      expect(trading.initialMarginBps).toBe(2_000);
      expect(trading.maintenanceMarginBps).toBe(1_000);
      expect(trading.takerFeeBps).toBe(sol.takerFeeBps);
      expect(trading.liquidationPenaltyBps).toBe(sol.liquidationPenaltyBps);
      expect(trading.maxStalePriceMs).toBe(sol.maxStalePriceMs);
    }
  });

  it("gives every market its own perpetual id", () => {
    const ids = MARKET_CATALOGUE.map((m) => m.trading.marketId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("keeps the SOL perpetual's tick, lot, fees and staleness as the built-in table has them", () => {
    const built = MARKETS.find((market) => market.id === "NSOL-PERP")!;
    const { trading } = MARKET_CATALOGUE[0]!;
    expect(trading.marketId).toBe(built.id);
    expect(trading.base).toBe(built.base);
    expect(trading.tickSize).toBe(built.tickSize);
    expect(trading.lotSize).toBe(built.lotSize);
    expect(trading.takerFeeBps).toBe(built.takerFeeBps);
    expect(trading.liquidationPenaltyBps).toBe(built.liquidationPenaltyBps);
    expect(trading.maxStalePriceMs).toBe(built.maxStalePriceMs);
  });

  it("keeps the NVDA perpetual's id, base, tick and lot as the built-in table has them", () => {
    const built = MARKETS.find((market) => market.id === "NNVDA-PERP")!;
    const { trading } = MARKET_CATALOGUE.find((m) => m.symbol === "NVDA")!;
    expect(trading.marketId).toBe(built.id);
    expect(trading.base).toBe(built.base);
    expect(trading.tickSize).toBe(built.tickSize);
    expect(trading.lotSize).toBe(built.lotSize);
  });

  it("builds a config that carries the table's numbers for a market the built-in table lacks", () => {
    for (const { symbol, trading } of MARKET_CATALOGUE) {
      if (MARKETS.some((market) => market.base === trading.base)) continue;
      const [perp] = enabledMarkets({ ENABLED_MARKETS: symbol });
      expect(perp).toMatchObject({
        id: trading.marketId,
        kind: "perp",
        quote: "nUSD",
        tickSize: trading.tickSize,
        lotSize: trading.lotSize,
        initialMarginBps: 2_000,
        maintenanceMarginBps: 1_000,
      });
    }
  });
});
