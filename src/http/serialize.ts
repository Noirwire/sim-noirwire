import type { Candle } from "../data/candles.js";
import { toDecimalString } from "../engine/money.js";
import type { Fill } from "../engine/types.js";
import { marketByPerpetualId, minOrderNotionalOf } from "../markets/catalogue.js";
import type { PriceCurve } from "../markets/price-curve.js";
import { sessionWindow } from "../markets/sessions.js";
import { SCALE_DECIMALS } from "../engine/money.js";

/** Every price, size and balance leaves as a plain decimal string, never a float or a raw bigint. */
export const money = (value: bigint): string => toDecimalString(value);

export const moneyOrNull = (value: bigint | null): string | null =>
  value === null ? null : toDecimalString(value);

export const tagString = (tag: bigint): string => tag.toString();

export const serializeFill = (fill: Fill) => ({
  market: fill.market,
  price: money(fill.price),
  size: money(fill.size),
  takerSide: fill.takerSide,
  takerTag: tagString(fill.takerTag),
  makerTag: tagString(fill.makerTag),
  timestampMs: fill.timestampMs,
  sequence: fill.sequence,
});

/** The fewest decimals that show a price on its tick: a tick of 0.01 gives 2. */
const priceDecimalsOf = (tickSize: bigint): number => {
  let decimals = SCALE_DECIMALS;
  while (decimals > 0 && tickSize % 10n ** BigInt(SCALE_DECIMALS - decimals + 1) === 0n) {
    decimals -= 1;
  }
  return decimals;
};

/**
 * What a markets list needs beyond the venue's own figures. A market the catalogue does not list
 * is a crypto market named by its base, always open, with the default minimum order.
 */
export const serializeMarketListing = (
  market: { id: string; base: string; tickSize: bigint },
  nowMs: number,
) => {
  const listed = marketByPerpetualId(market.id);
  return {
    group: listed?.assetClass ?? "crypto",
    name: listed?.name ?? market.base,
    priceDecimals: priceDecimalsOf(market.tickSize),
    minOrderNotional: money(minOrderNotionalOf(market.id)),
    session: listed
      ? sessionWindow(listed, nowMs)
      : { open: true, nextChangeAtMs: null, followingChangeAtMs: null },
  };
};

export const serializeCurve = (curve: PriceCurve) => ({
  market: curve.market,
  sequence: curve.sequence,
  referencePrice: moneyOrNull(curve.referencePrice),
  asOfMs: curve.asOfMs,
  reason: curve.reason,
  bids: curve.bids.map((level) => ({ price: money(level.price), size: money(level.size) })),
  asks: curve.asks.map((level) => ({ price: money(level.price), size: money(level.size) })),
});

export const serializeCandle = (candle: Candle) => ({
  startMs: candle.startMs,
  open: money(candle.open),
  high: money(candle.high),
  low: money(candle.low),
  close: money(candle.close),
  volume: money(candle.volume),
});
