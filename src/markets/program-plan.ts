import type { ProgramMakerConfig } from "../config/program-maker.js";
import { programLeverage } from "../config/program-maker.js";
import { SCALE, maxBigInt, minBigInt, roundDownToStep } from "../engine/money.js";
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

/**
 * The quotes for every market of the program layout from one budget. The program takes a quote
 * only while the price of its market and of every market the maker holds is fresh, so one held
 * market without a fresh price halts all quoting. The sizing is the shared plan's: the positions
 * after every quote fills the worst way, all markets at once, stay inside the equity's margin
 * capacity less the safety margin, and inside the per-market and total inventory limits. Because
 * no fill then needs clipping by the program's margin check, no fill order can break the bounds.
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
      sinceOpenMs: null,
      tickSize: view.tickSize,
      lotSize: view.lotSize,
      stopped: !fresh || input.pulled.has(limits.marketId),
      settings: {
        baseHalfSpreadBps: limits.baseHalfSpreadBps,
        sizePerSide: limits.sizePerSide,
        levels: limits.levels,
        maxPosition: withoutSlack(limits.maxPosition, config),
        minOrderNotional: MIN_ORDER_NOTIONAL,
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
  const configured = new Set(config.markets.map((limits) => limits.marketId));
  const plans = planShared(
    {
      account: { equity: account.equity, maxLeverage },
      markets: inputs,
      kept,
      otherOrders: account.orders.filter((order) => !configured.has(order.marketId)).length,
    },
    settings,
  );
  const orders: DesiredOrder[] = [];
  for (const plan of plans) {
    const view = viewOf.get(plan.marketId);
    if (view === undefined) continue;
    for (const quote of [...quotesOf(plan.bid), ...quotesOf(plan.ask)]) {
      const size = minBigInt(quote.size, showCapUnits(view, quote.price));
      if (size > 0n && notionalOf(size, quote.price) >= MIN_ORDER_NOTIONAL) {
        orders.push({ marketId: plan.marketId, side: quote.side, price: quote.price, size });
      }
    }
    if (!orders.some((order) => order.marketId === plan.marketId)) {
      const bare =
        "reason" in plan.bid ? plan.bid.reason : "reason" in plan.ask ? plan.ask.reason : null;
      reasons.set(plan.marketId, bare ?? "show-cap");
    }
  }
  return { orders, reasons, halted: null };
};
