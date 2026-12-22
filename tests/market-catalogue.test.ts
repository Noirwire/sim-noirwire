import { describe, expect, it } from "vitest";
import { MARKET_CATALOGUE, marketById, marketBySymbol } from "../src/markets/catalogue.js";
import { SOL_USD_FEED_NUMBER, magicblockPriceAddress } from "../src/prices/magicblock-price.js";

const FEED_NUMBERS: Record<string, number> = {
  SOL: 6,
  BTC: 1,
  ETH: 2,
  HYPE: 110,
  XRP: 14,
  DOGE: 13,
  NVDA: 1314,
  TSLA: 1435,
  AAPL: 922,
  GME: 1160,
  SPYx: 1843,
  XAU: 346,
  XAG: 345,
};

describe("the market catalogue", () => {
  it("gives every market its own id, symbol and feed address", () => {
    for (const field of ["id", "symbol", "feedAddress"] as const) {
      const values = MARKET_CATALOGUE.map((market) => market[field]);
      expect(new Set(values).size).toBe(values.length);
    }
  });

  it("looks a market up by id and by symbol, and finds nothing for an unknown one", () => {
    expect(marketById(6)?.symbol).toBe("NVDA");
    expect(marketBySymbol("XAG")?.id).toBe(12);
    expect(marketById(99)).toBeUndefined();
    expect(marketBySymbol("MSFT")).toBeUndefined();
  });

  it("keeps SOL at id 0 with the feed and exponent the bot already reads", () => {
    const sol = marketById(0);
    expect(sol?.symbol).toBe("SOL");
    expect(sol?.feedAddress).toBe(magicblockPriceAddress(SOL_USD_FEED_NUMBER).toBase58());
    expect(sol?.priceExponent).toBe(8);
  });

  it("holds the address the oracle derives for each market's feed number", () => {
    expect(MARKET_CATALOGUE.map((market) => market.symbol).sort()).toEqual(
      Object.keys(FEED_NUMBERS).sort(),
    );
    for (const market of MARKET_CATALOGUE) {
      expect(market.feedAddress).toBe(
        magicblockPriceAddress(FEED_NUMBERS[market.symbol]!).toBase58(),
      );
    }
  });

  it("cannot be changed once built", () => {
    expect(Object.isFrozen(MARKET_CATALOGUE)).toBe(true);
    expect(MARKET_CATALOGUE.every((market) => Object.isFrozen(market))).toBe(true);
  });
});
