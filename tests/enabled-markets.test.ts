import { describe, expect, it } from "vitest";
import { MARKETS } from "../src/engine/markets.js";
import { marketId } from "../src/http/schemas.js";
import { MARKET_CATALOGUE } from "../src/markets/catalogue.js";
import { enabledMarkets } from "../src/markets/enabled-markets.js";

describe("the markets enabled by configuration", () => {
  it("is the built-in table as it is while nothing is configured", () => {
    expect(enabledMarkets({})).toBe(MARKETS);
  });

  it("is the table's markets of each symbol named, in the order named", () => {
    expect(enabledMarkets({ ENABLED_MARKETS: "SOL" }).map((market) => market.id)).toEqual([
      "NSOL-PERP",
      "NSOL-NUSD",
    ]);
    expect(enabledMarkets({ ENABLED_MARKETS: " SOL , SOL" }).map((market) => market.id)).toEqual([
      "NSOL-PERP",
      "NSOL-NUSD",
    ]);
  });

  it("stops on a symbol the catalogue does not list", () => {
    expect(() => enabledMarkets({ ENABLED_MARKETS: "DOGE" })).toThrow("not a listed market");
    expect(() => enabledMarkets({ ENABLED_MARKETS: "SOL,," })).toThrow("not a listed market");
  });

  it("builds a valid perpetual for every listed symbol", () => {
    for (const { symbol, trading } of MARKET_CATALOGUE) {
      const configs = enabledMarkets({ ENABLED_MARKETS: symbol });
      const perp = configs.find((market) => market.kind === "perp");
      expect(perp?.id).toBe(trading.marketId);
      expect(perp?.base).toBe(trading.base);
      expect(perp?.tickSize).toBeGreaterThan(0n);
      expect(perp?.lotSize).toBeGreaterThan(0n);
    }
  });

  it("keeps the entries of a symbol the built-in table already carries", () => {
    expect(enabledMarkets({ ENABLED_MARKETS: "NVDA" })).toEqual(
      MARKETS.filter((market) => market.id === "NNVDA-PERP"),
    );
  });

  it("builds the markets of every symbol at once", () => {
    const all = MARKET_CATALOGUE.map((entry) => entry.symbol).join(",");
    const ids = enabledMarkets({ ENABLED_MARKETS: all }).map((market) => market.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("NXAG-PERP");
  });
});

describe("the market id the HTTP routes accept", () => {
  it("is every market of the built-in table while nothing is configured", () => {
    const schema = marketId({});
    for (const { id } of MARKETS) expect(schema.safeParse(id).success).toBe(true);
    expect(schema.safeParse("NBTC-PERP").success).toBe(false);
  });

  it("is only the enabled markets once some are configured", () => {
    const schema = marketId({ ENABLED_MARKETS: "SOL" });
    expect(schema.safeParse("NSOL-PERP").success).toBe(true);
    expect(schema.safeParse("NNVDA-PERP").success).toBe(false);
  });
});
