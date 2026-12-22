import type { MarketId, Side } from "../engine/types.js";
import { BPS_PER_WHOLE, minBigInt } from "../engine/money.js";

/** Every price and size is in the repo's scaled units, as a bigint. Nothing here uses floating point. */

/** Why a curve shows no levels. Closed: a client may switch on it. */
export const CURVE_REASONS = [
  "stood-down",
  "paused",
  "no-reference-price",
  "market-closed",
] as const;
export type CurveReason = (typeof CURVE_REASONS)[number];

/** A curve the maker has not confirmed again within this long is stale and is not current. */
export const CURVE_MAX_AGE_MS = 10_000;

export interface CurveLevel {
  price: bigint;
  size: bigint;
}

/** An order the venue has acknowledged as resting. */
export interface RestingOrder {
  side: Side;
  price: bigint;
  size: bigint;
}

/** What the maker could still add on each side, in base units, from its own margin headroom. */
export interface Headroom {
  buy: bigint;
  sell: bigint;
}

export interface PriceCurve {
  market: MarketId;
  /** Rises by one with every curve published for the market. */
  sequence: number;
  /** The price the maker quoted around, or null where it has none. */
  referencePrice: bigint | null;
  /** When the levels last changed. */
  asOfMs: number;
  /** Highest price first. Empty is allowed and explicit. */
  bids: CurveLevel[];
  /** Lowest price first. Empty is allowed and explicit. */
  asks: CurveLevel[];
  /** Why there are no levels, or null for a curve that is live (one side may still be empty). */
  reason: CurveReason | null;
}

export interface CurveInput {
  market: MarketId;
  sequence: number;
  referencePrice: bigint | null;
  asOfMs: number;
  /** Only orders the venue has acknowledged as resting. */
  resting: readonly RestingOrder[];
  /** Cuts each side to what the maker could fill; null leaves the resting sizes as they are. */
  headroom: Headroom | null;
  /** Set while the maker is not quoting: the curve then has no levels, whatever `resting` holds. */
  reason: CurveReason | null;
}

/**
 * One side's levels from best outward: orders at one price are added together, and the running
 * total never passes `room`, so a level is cut to what is left and later levels are dropped.
 */
const sideLevels = (
  resting: readonly RestingOrder[],
  side: Side,
  room: bigint | null,
): CurveLevel[] => {
  const bySize = new Map<bigint, bigint>();
  for (const order of resting) {
    if (order.side !== side || order.size <= 0n) continue;
    bySize.set(order.price, (bySize.get(order.price) ?? 0n) + order.size);
  }
  const ascending = ([a]: [bigint, bigint], [b]: [bigint, bigint]): number =>
    a < b ? -1 : a > b ? 1 : 0;
  // Bids run from the highest price down, asks from the lowest up.
  const best = [...bySize].sort((a, b) => (side === "sell" ? ascending(a, b) : ascending(b, a)));
  const levels: CurveLevel[] = [];
  let left = room;
  for (const [price, size] of best) {
    const shown = left === null ? size : minBigInt(size, left);
    if (shown <= 0n) break;
    levels.push({ price, size: shown });
    if (left !== null) left -= shown;
  }
  return levels;
};

/** The curve for one market from the orders the maker has confirmed resting. */
export const buildCurve = (input: CurveInput): PriceCurve => {
  const { market, sequence, referencePrice, asOfMs, resting, headroom, reason } = input;
  const live = reason === null;
  return {
    market,
    sequence,
    referencePrice,
    asOfMs,
    bids: live ? sideLevels(resting, "buy", headroom?.buy ?? null) : [],
    asks: live ? sideLevels(resting, "sell", headroom?.sell ?? null) : [],
    reason,
  };
};

export interface SizePrice {
  /** Null when nothing fills. */
  averagePrice: bigint | null;
  filledSize: bigint;
  fullyFills: boolean;
  /** The last price the walk reached; null when nothing fills. */
  worstPrice: bigint | null;
  /** The average price against the reference price in whole basis points, positive when worse for the user. Null without a fill or a reference price. */
  slippageBps: bigint | null;
}

/** Integer division of `a` by a positive `b`, rounded toward plus infinity. */
const ceilDiv = (a: bigint, b: bigint): bigint => a / b + (a % b > 0n ? 1n : 0n);

/**
 * The price for `size` on `side`. A buyer walks the asks, a seller the bids, best level first,
 * taking from each level until the size is filled or the levels run out.
 *
 * averagePrice = the sum of price * taken over the levels, divided by the filled size, as an
 * integer: a buyer's average is rounded up and a seller's down, so the figure is never better for
 * the user than the walk. slippageBps = the adverse gap of that average to the reference price
 * (average minus reference for a buyer, reference minus average for a seller) times 10,000 over
 * the reference, rounded up, so it is never smaller than the true gap. worstPrice is the price of
 * the last level touched. A size of zero or less, or a side with no levels, fills nothing.
 */
export const priceForSize = (curve: PriceCurve, side: Side, size: bigint): SizePrice => {
  const levels = side === "buy" ? curve.asks : curve.bids;
  let filledSize = 0n;
  let notional = 0n;
  let worstPrice: bigint | null = null;
  for (const level of levels) {
    if (filledSize >= size) break;
    const taken = minBigInt(level.size, size - filledSize);
    if (taken <= 0n) continue;
    filledSize += taken;
    notional += level.price * taken;
    worstPrice = level.price;
  }
  if (filledSize === 0n) {
    return {
      averagePrice: null,
      filledSize,
      fullyFills: false,
      worstPrice: null,
      slippageBps: null,
    };
  }
  const averagePrice = side === "buy" ? ceilDiv(notional, filledSize) : notional / filledSize;
  const reference = curve.referencePrice;
  const gap = side === "buy" ? averagePrice - (reference ?? 0n) : (reference ?? 0n) - averagePrice;
  const slippageBps =
    reference === null || reference <= 0n ? null : ceilDiv(gap * BPS_PER_WHOLE, reference);
  return { averagePrice, filledSize, fullyFills: filledSize === size, worstPrice, slippageBps };
};
