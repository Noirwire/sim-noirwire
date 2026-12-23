import type { MarketId } from "../engine/types.js";

export type AssetClass = "crypto" | "stock" | "index" | "metal";

/** When the oracle publishes a live price for a market; `sessions.ts` turns it into open and closed times. */
export type SessionKind = "always-open" | "us-equity" | "metals";

/**
 * How a perpetual market trades. Sizes are in the bot's scale (millionths of a base unit) and
 * prices in quote atoms per whole base unit, so a lot of `lotSize` is worth `price * lotSize / 1e6`
 * quote atoms. The caps are in lots.
 */
export interface TradingParameters {
  /** The id the bot, the HTTP routes and the deployments use for the perpetual. */
  readonly marketId: MarketId;
  /** The base token's name as the bot's market table spells it. */
  readonly base: string;
  readonly tickSize: bigint;
  readonly lotSize: bigint;
  readonly initialMarginBps: number;
  readonly maintenanceMarginBps: number;
  readonly liquidationPenaltyBps: number;
  readonly takerFeeBps: number;
  readonly maxStalePriceMs: number;
  /** The smallest order, in quote atoms. */
  readonly minOrderNotional: bigint;
  /** The most open interest, long or short, the market takes. */
  readonly openInterestCapLots: bigint;
  /** The most one trader may hold on one side. */
  readonly positionCapLots: bigint;
}

export interface Market {
  readonly id: number;
  readonly symbol: string;
  readonly name: string;
  readonly assetClass: AssetClass;
  /** The oracle's price account for the market, as base58. It lives inside the rollup only. */
  readonly feedAddress: string;
  /** The number of decimals the price account stores, positive: 8 for 10^-8. */
  readonly priceExponent: number;
  readonly session: SessionKind;
  readonly trading: TradingParameters;
}

const market = (entry: Market): Market => Object.freeze(entry);

/** One USDC, the smallest order of every market. */
export const MIN_ORDER_NOTIONAL = 1_000_000n;

const LAUNCH_RISK = {
  initialMarginBps: 2_000,
  maintenanceMarginBps: 1_000,
  liquidationPenaltyBps: 100,
  takerFeeBps: 5,
  maxStalePriceMs: 30_000,
  minOrderNotional: MIN_ORDER_NOTIONAL,
} as const;

export const MARKET_CATALOGUE: readonly Market[] = Object.freeze([
  market({
    id: 0,
    symbol: "SOL",
    name: "Solana",
    assetClass: "crypto",
    feedAddress: "ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu",
    priceExponent: 8,
    session: "always-open",
    trading: {
      ...LAUNCH_RISK,
      marketId: "NSOL-PERP",
      base: "SOL",
      tickSize: 10_000n,
      lotSize: 1_000n,
      openInterestCapLots: 3_200n,
      positionCapLots: 1_600n,
    },
  }),
  market({
    id: 1,
    symbol: "BTC",
    name: "Bitcoin",
    assetClass: "crypto",
    feedAddress: "71wtTRDY8Gxgw56bXFt2oc6qeAbTxzStdNiC425Z51sr",
    priceExponent: 8,
    session: "always-open",
    trading: {
      ...LAUNCH_RISK,
      marketId: "NBTC-PERP",
      base: "BTC",
      tickSize: 10_000_000n,
      lotSize: 1n,
      openInterestCapLots: 4_500n,
      positionCapLots: 2_250n,
    },
  }),
  market({
    id: 2,
    symbol: "ETH",
    name: "Ether",
    assetClass: "crypto",
    feedAddress: "5vaYr1hpv8yrSpu8w3K95x22byYxUJCCNCSYJtqVWPvG",
    priceExponent: 8,
    session: "always-open",
    trading: {
      ...LAUNCH_RISK,
      marketId: "NETH-PERP",
      base: "ETH",
      tickSize: 200_000n,
      lotSize: 10n,
      openInterestCapLots: 13_500n,
      positionCapLots: 6_750n,
    },
  }),
  market({
    id: 3,
    symbol: "HYPE",
    name: "Hyperliquid",
    assetClass: "crypto",
    feedAddress: "CxEkVoCUwSAprvAhdWRPH63JeioQVNDtyZYEMRXuLu6x",
    priceExponent: 8,
    session: "always-open",
    trading: {
      ...LAUNCH_RISK,
      marketId: "NHYPE-PERP",
      base: "HYPE",
      tickSize: 2_000n,
      lotSize: 1_000n,
      openInterestCapLots: 10_000n,
      positionCapLots: 4_000n,
    },
  }),
  market({
    id: 4,
    symbol: "NVDA",
    name: "NVIDIA",
    assetClass: "stock",
    feedAddress: "3AD13yFytFWiLQbcGsnEXDeWZ9GZezSx6Y3NqZRoJMaC",
    priceExponent: 5,
    session: "us-equity",
    trading: {
      ...LAUNCH_RISK,
      marketId: "NNVDA-PERP",
      base: "NVDAx",
      tickSize: 10_000n,
      lotSize: 100n,
      openInterestCapLots: 11_000n,
      positionCapLots: 5_500n,
    },
  }),
  market({
    id: 5,
    symbol: "TSLA",
    name: "Tesla",
    assetClass: "stock",
    feedAddress: "8L7ccCxTBZaLsMMdhAod5fFnpdEWGSDPW4y1td7y3y8N",
    priceExponent: 5,
    session: "us-equity",
    trading: {
      ...LAUNCH_RISK,
      marketId: "NTSLA-PERP",
      base: "TSLAx",
      tickSize: 40_000n,
      lotSize: 25n,
      openInterestCapLots: 16_500n,
      positionCapLots: 8_250n,
    },
  }),
  market({
    id: 6,
    symbol: "AAPL",
    name: "Apple",
    assetClass: "stock",
    feedAddress: "B3P5AnSryJKeMk3FZcXsmpKVqoNmGYQE1rfE5KaoZNt1",
    priceExponent: 5,
    session: "us-equity",
    trading: {
      ...LAUNCH_RISK,
      marketId: "NAAPL-PERP",
      base: "AAPLx",
      tickSize: 20_000n,
      lotSize: 50n,
      openInterestCapLots: 14_800n,
      positionCapLots: 7_400n,
    },
  }),
  market({
    id: 7,
    symbol: "GME",
    name: "GameStop",
    assetClass: "stock",
    feedAddress: "BjxWySYsKPbDfsNxLRPocTEB55RRPbAuWqMqUJHVgqpE",
    priceExponent: 5,
    session: "us-equity",
    trading: {
      ...LAUNCH_RISK,
      marketId: "NGME-PERP",
      base: "GMEx",
      tickSize: 2_000n,
      lotSize: 500n,
      openInterestCapLots: 9_000n,
      positionCapLots: 4_500n,
    },
  }),
  market({
    id: 8,
    symbol: "SPYx",
    name: "S&P 500 token",
    assetClass: "index",
    feedAddress: "CWMAJWFKWt3ftkmvFNdmEDsaQeSc2TTKtkVAUgMHNdTo",
    priceExponent: 8,
    session: "always-open",
    trading: {
      ...LAUNCH_RISK,
      marketId: "NSPYX-PERP",
      base: "SPYx",
      tickSize: 50_000n,
      lotSize: 20n,
      openInterestCapLots: 14_500n,
      positionCapLots: 7_250n,
    },
  }),
  market({
    id: 9,
    symbol: "XAU",
    name: "Gold",
    assetClass: "metal",
    feedAddress: "9Eko45pM9kMQpz9N5d6Rcki8FMKUeyFb1tWhvixhBHBn",
    priceExponent: 3,
    session: "metals",
    trading: {
      ...LAUNCH_RISK,
      marketId: "NXAU-PERP",
      base: "XAU",
      tickSize: 250_000n,
      lotSize: 4n,
      openInterestCapLots: 11_400n,
      positionCapLots: 5_700n,
    },
  }),
  market({
    id: 10,
    symbol: "XAG",
    name: "Silver",
    assetClass: "metal",
    feedAddress: "EB7efVhxL25Jthxf6jJyzFdbJnRvsvJ2CurdRxyGucmS",
    priceExponent: 5,
    session: "metals",
    trading: {
      ...LAUNCH_RISK,
      marketId: "NXAG-PERP",
      base: "XAG",
      tickSize: 4_000n,
      lotSize: 250n,
      openInterestCapLots: 4_700n,
      positionCapLots: 2_350n,
    },
  }),
]);

/** The catalogue entry of the perpetual the bot and the HTTP routes call `marketId`. */
export const marketByPerpetualId = (marketId: MarketId): Market | undefined =>
  MARKET_CATALOGUE.find((entry) => entry.trading.marketId === marketId);

/** The smallest order of a perpetual; one the catalogue does not list takes the default. */
export const minOrderNotionalOf = (marketId: MarketId): bigint =>
  marketByPerpetualId(marketId)?.trading.minOrderNotional ?? MIN_ORDER_NOTIONAL;

export const marketBySymbol = (symbol: string): Market | undefined =>
  MARKET_CATALOGUE.find((entry) => entry.symbol === symbol);
