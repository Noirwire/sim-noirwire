import type { ProgramMakerConfig } from "../config/program-maker.js";
import { programLeverage } from "../config/program-maker.js";
import { SCALE, absBigInt, maxBigInt, minBigInt, roundDownToStep } from "../engine/money.js";
import { MIN_ORDER_NOTIONAL } from "./catalogue.js";
import type { ProgramAccountView, ProgramMarketView } from "./program-adapter.js";
import {
  DEFAULT_GLOBAL_SETTINGS,
  heldNotional,
  notionalOf,
  quotesOf,
  type GlobalSettings,
  type MarketInput,
} from "./quote-plan.js";
import { type KeptOrders, planShared, reservedBy } from "./shared-plan.js";

const BPS = 10_000n;

/** The program limits a seat's resting orders per market (`maxOpenOrders`) and not across markets. */
const NO_LIMIT_ACROSS_MARKETS = Number.MAX_SAFE_INTEGER;

export interface DesiredOrder {
  marketId: number;
  side: "buy" | "sell";
  price: bigint;
  size: bigint;
}

export interface ProgramPlanInput {
  config: ProgramMakerConfig;
  markets: readonly ProgramMarketView[];
  account: ProgramAccountView;
  /** A recent price range per market, in bps. */
  volatilityBps: ReadonlyMap<number, number>;
  /** Markets whose price is moving too fast to quote into. */
  pulled: ReadonlySet<number>;
  /** Orders that stay on the book: their markets get no new quotes, and what they could add is reserved. */
  kept?: readonly KeptOrders[];
}

export interface ProgramPlan {
  orders: DesiredOrder[];
  /** Why a market shows nothing, for the markets that show nothing. */
  reasons: Map<number, string>;
  /** Set when nothing at all may be quoted, and why. */
  halted: string | null;
}

const isFresh = (
  view: ProgramMarketView | undefined,
  maxAgeMs: number,
): view is ProgramMarketView =>
  view !== undefined &&
  view.fresh &&
  view.price !== null &&
  view.price > 0n &&
  (view.priceAgeMs ?? 0) <= maxAgeMs;

/**
 * A limit less the share a resting order may exceed its plan by while it stays on the book
 * (`requoteThresholdBps`), so that an order that stays is still inside the limit itself.
 */
const withoutSlack = (limit: bigint, config: ProgramMakerConfig): bigint =>
  (limit * (BPS - BigInt(config.requoteThresholdBps))) / BPS;

const showCapUnits = (view: ProgramMarketView, price: bigint): bigint =>
  roundDownToStep((view.maxOrderNotional * SCALE) / price, view.lotSize);

const leastNotional = (view: ProgramMarketView): bigint =>
  maxBigInt(MIN_ORDER_NOTIONAL, view.minOrderNotional);

const leastFill = (view: ProgramMarketView): bigint => maxBigInt(view.minSize, view.lotSize);

/**
 * Whether the program takes the order at all: it refuses a shared order unless a fill of the
 * market's least size at the order's price would leave the account meeting initial margin, every
 * position at its price. Counted without rounding, times 10^4 and the scale on both sides.
 */
const passesPlacementMargin = (
  order: DesiredOrder,
  equity: bigint,
  positions: ReadonlyMap<number, bigint>,
  viewOf: ReadonlyMap<number, ProgramMarketView>,
): boolean => {
  const view = viewOf.get(order.marketId)!;
  const mark = view.price ?? 0n;
  const signed = order.side === "buy" ? leastFill(view) : -leastFill(view);
  const after = new Map(positions);
  after.set(order.marketId, (after.get(order.marketId) ?? 0n) + signed);
  let need = 0n;
  for (const [marketId, size] of after) {
    const held = viewOf.get(marketId);
    if (held?.price) need += absBigInt(size) * held.price * BigInt(held.initialMarginBps);
  }
  const equityAfter = equity * SCALE + signed * (mark - order.price);
  return equityAfter * BPS >= need;
};

/** The innermost `limit` orders of a market, taking the two sides in turn. */
const innermost = (orders: readonly DesiredOrder[], limit: number): DesiredOrder[] => {
  const bids = orders
    .filter((order) => order.side === "buy")
    .sort((a, b) => (a.price > b.price ? -1 : 1));
  const asks = orders
    .filter((order) => order.side === "sell")
    .sort((a, b) => (a.price < b.price ? -1 : 1));
  const turns = Array.from({ length: Math.max(bids.length, asks.length) }, (_, at) =>
    [bids[at], asks[at]].filter((order) => order !== undefined),
  );
  return turns.flat().slice(0, Math.max(limit, 0));
};

const sessionReason = (view: ProgramMarketView): string | null =>
  view.refusedBecause ??
  (view.session === "closed"
    ? "closed-session"
    : view.session === "reopening"
      ? "reopening"
      : null);

/**
 * The quotes for every market of the program layout from one budget. The program fills a quote
 * only while the price of its market and of every market the maker holds is fresh, so one held
 * market without a fresh price halts all quoting. It takes no shared order in a session that is
 * not open, not even one that cuts a position, so such a market shows nothing. The sizing is the
 * shared plan's: the positions after every quote fills the worst way, all markets at once, stay
 * inside the equity's margin capacity less the safety margin, and inside the per-market and total
 * inventory limits. The program clips every fill, one that cuts a position too, so that initial
 * margin holds after it; sized this way no fill needs clipping while the prices stand. Each order
 * stays under the show cap and over the least notional, each market within its own order limit,
 * and no order is shown that the program would refuse for the margin a one-lot fill needs.
 */
export const planProgramQuotes = (input: ProgramPlanInput): ProgramPlan => {
  const { config, markets, account, kept = [] } = input;
  const viewOf = new Map(markets.map((view) => [view.marketId, view]));
  const held = account.positions.filter((position) => position.size !== 0n);
  const blind = held.find(
    (position) => !isFresh(viewOf.get(position.marketId), config.maxPriceAgeMs),
  );
  if (blind) {
    return {
      orders: [],
      reasons: new Map(),
      halted: `market ${blind.marketId} holds a position and has no fresh price`,
    };
  }
  const positionOf = new Map(held.map((position) => [position.marketId, position.size]));
  const reasons = new Map<number, string>();
  const inputs: MarketInput[] = [];
  for (const limits of config.markets) {
    const view = viewOf.get(limits.marketId);
    if (view === undefined || view.price === null || view.price <= 0n) {
      reasons.set(limits.marketId, "no-data");
      continue;
    }
    const fresh = isFresh(view, config.maxPriceAgeMs);
    inputs.push({
      marketId: limits.marketId,
      markPrice: view.price,
      priceAgeMs: fresh ? (view.priceAgeMs ?? 0) : config.maxPriceAgeMs + 1,
      session: view.session,
      position: positionOf.get(limits.marketId) ?? 0n,
      volatilityBps: input.volatilityBps.get(limits.marketId) ?? 0,
      sinceOpenMs: view.sinceOpenMs,
      tickSize: view.tickSize,
      lotSize: view.lotSize,
      stopped: !fresh || input.pulled.has(limits.marketId) || sessionReason(view) !== null,
      settings: {
        baseHalfSpreadBps: limits.baseHalfSpreadBps,
        sizePerSide: limits.sizePerSide,
        levels: limits.levels,
        maxPosition: withoutSlack(limits.maxPosition, config),
        minOrderNotional: leastNotional(view),
      },
    });
  }
  const mostMargin = Math.max(...markets.map((view) => view.initialMarginBps), 0);
  const maxLeverage = mostMargin > 0 ? programLeverage(mostMargin) : 0;
  const reserved = reservedBy(inputs, kept);
  const room = maxBigInt(
    withoutSlack(config.totalInventoryLimit, config) - heldNotional(inputs) - reserved,
    0n,
  );
  const settings: GlobalSettings = {
    ...DEFAULT_GLOBAL_SETTINGS,
    keptFreeFraction: config.safetyMarginFraction,
    maxTotalQuoted: room,
    maxPriceAgeMs: config.maxPriceAgeMs,
  };
  const plans = planShared(
    {
      account: { equity: account.equity, maxLeverage },
      markets: inputs,
      kept,
      otherOrders: 0,
      orderLimit: NO_LIMIT_ACROSS_MARKETS,
    },
    settings,
  );
  const orders: DesiredOrder[] = [];
  for (const plan of plans) {
    const view = viewOf.get(plan.marketId);
    if (view === undefined) continue;
    const shown: DesiredOrder[] = [];
    let marginShort = false;
    for (const quote of [...quotesOf(plan.bid), ...quotesOf(plan.ask)]) {
      const size = minBigInt(quote.size, showCapUnits(view, quote.price));
      if (size < leastFill(view) || notionalOf(size, quote.price) < leastNotional(view)) continue;
      const order = { marketId: plan.marketId, side: quote.side, price: quote.price, size };
      if (passesPlacementMargin(order, account.equity, positionOf, viewOf)) shown.push(order);
      else marginShort = true;
    }
    const standing = kept.find((entry) => entry.marketId === plan.marketId)?.orders.length ?? 0;
    orders.push(...innermost(shown, view.maxOpenOrders - standing));
    if (shown.length === 0) {
      const bare =
        "reason" in plan.bid ? plan.bid.reason : "reason" in plan.ask ? plan.ask.reason : null;
      const why = sessionReason(view) ?? (marginShort ? "margin" : (bare ?? "show-cap"));
      reasons.set(plan.marketId, why);
    }
  }
  return { orders, reasons, halted: null };
};
