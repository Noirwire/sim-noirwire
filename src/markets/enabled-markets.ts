import type { Config } from "../config/config.js";
import { MARKETS, type MarketConfig } from "../engine/markets.js";
import { marketBySymbol } from "./catalogue.js";

/**
 * The markets this process runs: the built-in table as it is while `ENABLED_MARKETS` is unset,
 * otherwise the table's markets for the catalogue symbols named, in the order named. A symbol the
 * catalogue does not list, or that the table has no trading parameters for, is an error and
 * stops the start rather than being skipped.
 */
export const enabledMarkets = (
  config: Pick<Config, "ENABLED_MARKETS">,
): readonly MarketConfig[] => {
  if (config.ENABLED_MARKETS === undefined) return MARKETS;
  const symbols = [...new Set(config.ENABLED_MARKETS.split(",").map((symbol) => symbol.trim()))];
  return symbols.flatMap((symbol) => {
    if (!marketBySymbol(symbol))
      throw new Error(`ENABLED_MARKETS names ${symbol}, which is not a listed market`);
    const configs = MARKETS.filter((market) => market.base === symbol);
    if (configs.length === 0)
      throw new Error(`ENABLED_MARKETS names ${symbol}, which has no trading parameters yet`);
    return configs;
  });
};
