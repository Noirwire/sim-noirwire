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

  it("stops on a listed symbol that has no trading parameters yet", () => {
    for (const { symbol } of MARKET_CATALOGUE.filter((entry) => entry.symbol !== "SOL")) {
      if (MARKETS.some((market) => market.base === symbol)) continue;
      expect(() => enabledMarkets({ ENABLED_MARKETS: symbol })).toThrow(
        `${symbol}, which has no trading parameters yet`,
      );
    }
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
