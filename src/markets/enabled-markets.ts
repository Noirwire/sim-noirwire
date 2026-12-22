import type { Config } from "../config/config.js";
import { MARKETS, type MarketConfig } from "../engine/markets.js";
import { type TradingParameters, marketBySymbol } from "./catalogue.js";

const perpetualOf = (trading: TradingParameters): MarketConfig => ({
  id: trading.marketId,
  kind: "perp",
  base: trading.base,
  quote: "nUSD",
  tickSize: trading.tickSize,
  lotSize: trading.lotSize,
  initialMarginBps: trading.initialMarginBps,
  maintenanceMarginBps: trading.maintenanceMarginBps,
  liquidationPenaltyBps: trading.liquidationPenaltyBps,
  takerFeeBps: trading.takerFeeBps,
  maxStalePriceMs: trading.maxStalePriceMs,
});

/**
 * The markets this process runs: the built-in table as it is while `ENABLED_MARKETS` is unset,
 * otherwise the markets of the catalogue symbols named, in the order named. A symbol the built-in
 * table already carries keeps its entries as they are; any other is built from the catalogue's
 * trading parameters. A symbol the catalogue does not list is an error and stops the start
 * rather than being skipped.
 */
export const enabledMarkets = (
  config: Pick<Config, "ENABLED_MARKETS">,
): readonly MarketConfig[] => {
  if (config.ENABLED_MARKETS === undefined) return MARKETS;
  const symbols = [...new Set(config.ENABLED_MARKETS.split(",").map((symbol) => symbol.trim()))];
  return symbols.flatMap((symbol) => {
    const listed = marketBySymbol(symbol);
    if (!listed) throw new Error(`ENABLED_MARKETS names ${symbol}, which is not a listed market`);
    const existing = MARKETS.filter((market) => market.base === listed.trading.base);
    return existing.length > 0 ? existing : [perpetualOf(listed.trading)];
  });
};
