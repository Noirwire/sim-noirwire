import { SCALE } from "../engine/money.js";
import { MIN_ORDER_NOTIONAL } from "./catalogue.js";
import type { SessionState } from "./sessions.js";

/** Every amount is in nUSD (6 decimals), every price in nUSD per unit, every size in units scaled by 10^6. */

export interface MarketSettings {
  /** The least each quote sits from the mark, before any widening. */
  baseHalfSpreadBps: number;
  /** What one side shows in total, split equally across its levels. */
  sizePerSide: bigint;
  levels: number;
  /** The most the maker holds in this market, as notional at the mark. */
  maxPosition: bigint;
  /** The market's smallest order: a level worth less at its price is dropped. */
  minOrderNotional: bigint;
}

export interface GlobalSettings {
  /** The share of the margin capacity that is never quoted into. */
  keptFreeFraction: number;
  /** Below this share of the quotable capacity left, exposure-increasing sizes shrink in a straight line to nothing. */
  softZoneFraction: number;
  /** The most all exposure-increasing quotes may show in total; every one is scaled down together past it. */
  maxTotalQuoted: bigint;
  /**
   * Count each market once in `maxTotalQuoted`, by the larger of its two sides: the most the markets
   * could add if each went its worst way at the same time. Off, both sides of every market are counted.
   */
  countWorstSideOnly?: boolean;
  /** A price older than this is not quoted into. */
  maxPriceAgeMs: number;
  levelStepBps: number;
  /** The growing side sits this much further out, and shrinks, at a full position. */
  maxSkewBps: number;
  /** The share of the growing side's size taken away at a full position. */
  skewSizeCutFraction: number;
  /** The half-spread grows by this share of the volatility estimate. */
  volatilityShare: number;
  /** Extra half-spread right after a market opens, falling in a straight line to nothing over `openWideningMs`. */
  openWideningBps: number;
  openWideningMs: number;
}

export const DEFAULT_MARKET_SETTINGS: MarketSettings = {
  baseHalfSpreadBps: 15,
  sizePerSide: 600n * SCALE,
  levels: 3,
  maxPosition: 1_000n * SCALE,
  minOrderNotional: MIN_ORDER_NOTIONAL,
};

export const DEFAULT_GLOBAL_SETTINGS: GlobalSettings = {
  keptFreeFraction: 0.1,
  softZoneFraction: 0.5,
  maxTotalQuoted: 20_000n * SCALE,
  maxPriceAgeMs: 10_000,
  levelStepBps: 5,
  maxSkewBps: 20,
  skewSizeCutFraction: 0.8,
  volatilityShare: 0.5,
  openWideningBps: 20,
  openWideningMs: 30 * 60_000,
};

export interface MakerAccount {
  equity: bigint;
  maxLeverage: number;
  /** Notional that orders staying on the book already claim: taken off the margin capacity before anything is quoted. */
  reserved?: bigint;
}

export interface MarketInput {
  marketId: number;
  markPrice: bigint;
  priceAgeMs: number;
  session: SessionState;
  /** The maker's signed size here: positive long, negative short. */
  position: bigint;
  /** A recent price range in bps; the half-spread grows by `volatilityShare` of it. */
  volatilityBps: number;
  /** How long ago the market opened, for a market that closes; null for one that never does. */
  sinceOpenMs: number | null;
  tickSize: bigint;
  lotSize: bigint;
  /** Set by the loss and stale-price stops: nothing is quoted. */
  stopped: boolean;
  /** In units, where the venue has one: a side's position and all its resting orders together never pass it. */
  positionCap?: bigint;
  settings: MarketSettings;
}

export type NoQuoteReason =
  | "stopped"
  | "closed-session"
  | "reopening"
  | "stale-price"
  | "no-headroom"
  | "position-limit"
  | "under-minimum"
  | "no-valid-price"
  | "order-cap";

/** The most shared-budget orders the maker may have resting at once, across all markets. */
export const MAX_RESTING_ORDERS = 56;

/** Every planned quote is an ordinary shared-budget order; its margin is checked when it fills, and a fill that cuts the position is always allowed. */
export interface PlannedQuote {
  side: "buy" | "sell";
  price: bigint;
  size: bigint;
}

export type SidePlan = { quotes: PlannedQuote[] } | { reason: NoQuoteReason };

export interface MarketPlan {
  marketId: number;
  bid: SidePlan;
  ask: SidePlan;
}
