import {
  SCALE,
  absBigInt,
  maxBigInt,
  minBigInt,
  roundDownToStep,
  roundUpToStep,
} from "../engine/money.js";
import {
  DEFAULT_GLOBAL_SETTINGS,
  MAX_RESTING_ORDERS,
  type GlobalSettings,
  type MakerAccount,
  type MarketInput,
  type MarketPlan,
  type NoQuoteReason,
  type PlannedQuote,
  type SidePlan,
} from "./quote-plan-types.js";

export * from "./quote-plan-types.js";

type Side = "buy" | "sell";

const MILLI = 1_000n;
const BPS_MILLI_DENOMINATOR = 10_000n * MILLI;

const toMilli = (value: number): bigint => BigInt(Math.round(value * 1_000));

export const notionalOf = (units: bigint, price: bigint): bigint => (units * price) / SCALE;

const unitsOf = (notional: bigint, price: bigint): bigint =>
  price > 0n ? (notional * SCALE) / price : 0n;

/** The notional the account's equity carries at its leverage, none for an equity that is gone. */
export const capacityOf = (account: MakerAccount): bigint =>
  account.equity > 0n ? (account.equity * toMilli(account.maxLeverage)) / MILLI : 0n;

export const heldNotional = (markets: readonly MarketInput[]): bigint =>
  markets.reduce(
    (sum, market) => sum + notionalOf(absBigInt(market.position), market.markPrice),
    0n,
  );

export interface Budget {
  /** The notional the maker may still add: the quotable capacity less the positions and what is reserved. */
  headroom: bigint;
  softZone: bigint;
}

export const budgetOf = (
  account: MakerAccount,
  markets: readonly MarketInput[],
  settings: GlobalSettings,
): Budget => {
  const used = heldNotional(markets) + (account.reserved ?? 0n);
  const quotable = (capacityOf(account) * (MILLI - toMilli(settings.keptFreeFraction))) / MILLI;
  return {
    headroom: maxBigInt(quotable - used, 0n),
    softZone: (quotable * toMilli(settings.softZoneFraction)) / MILLI,
  };
};

/** The share of the exposure-increasing size kept, in thousandths: all of it until the soft zone, then in a straight line to nothing. */
const keptMilli = (budget: Budget): bigint =>
  budget.softZone <= 0n || budget.headroom >= budget.softZone
    ? MILLI
    : (budget.headroom * MILLI) / budget.softZone;

const blockReason = (market: MarketInput, settings: GlobalSettings): NoQuoteReason | null => {
  if (market.stopped) return "stopped";
  if (market.session === "closed") return "closed-session";
  if (market.session === "reopening") return "reopening";
  if (market.markPrice <= 0n || market.priceAgeMs > settings.maxPriceAgeMs) return "stale-price";
  return null;
};

/** The position as a share of its limit, signed, in thousandths and held within one. */
const inventoryMilli = (market: MarketInput): bigint => {
  const limit = market.settings.maxPosition;
  if (limit <= 0n) return 0n;
  const held = (notionalOf(market.position, market.markPrice) * MILLI) / limit;
  return maxBigInt(-MILLI, minBigInt(held, MILLI));
};

const growsPosition = (side: Side, inventory: bigint): boolean =>
  side === "buy" ? inventory > 0n : inventory < 0n;

const reducibleUnits = (side: Side, position: bigint): bigint =>
  side === "buy" ? maxBigInt(-position, 0n) : maxBigInt(position, 0n);

/** How many units a side may add to the exposure before this market's position limit. */
const roomUnits = (side: Side, market: MarketInput): bigint => {
  const { position, markPrice, settings } = market;
  const sameDirection = side === "buy" ? position >= 0n : position <= 0n;
  const held = sameDirection ? notionalOf(absBigInt(position), markPrice) : 0n;
  return unitsOf(maxBigInt(settings.maxPosition - held, 0n), markPrice);
};

interface SideDraft {
  side: Side;
  market: MarketInput;
  /** Units that cut the position the maker holds: never reduced. */
  reducing: bigint;
  /** Units that add exposure, after the headroom and position limit: scaled again by the total cap. */
  adding: bigint;
  /** Why the side has nothing to show, should it come to nothing. */
  empty: NoQuoteReason;
  extraSpreadBps: number;
}

const draftSide = (
  side: Side,
  market: MarketInput,
  budget: Budget,
  settings: GlobalSettings,
): SideDraft => {
  const inventory = inventoryMilli(market);
  const growing = growsPosition(side, inventory);
  const skew = absBigInt(inventory);
  const cut = growing ? (toMilli(settings.skewSizeCutFraction) * skew) / MILLI : 0n;
  const wanted = (unitsOf(market.settings.sizePerSide, market.markPrice) * (MILLI - cut)) / MILLI;
  const reducing = minBigInt(wanted, reducibleUnits(side, market.position));
  const addable = minBigInt(roomUnits(side, market), unitsOf(budget.headroom, market.markPrice));
  const atLimit =
    notionalOf(absBigInt(market.position), market.markPrice) >= market.settings.maxPosition;
  const adding = atLimit
    ? 0n
    : minBigInt(((wanted - reducing) * keptMilli(budget)) / MILLI, addable);
  const noHeadroom = budget.headroom <= 0n;
  return {
    side,
    market,
    reducing,
    adding,
    empty: noHeadroom ? "no-headroom" : "position-limit",
    extraSpreadBps: growing ? (settings.maxSkewBps * Number(skew)) / 1_000 : 0,
  };
};

const widenedSpreadBps = (market: MarketInput, settings: GlobalSettings): number => {
  const sinceOpen = market.sinceOpenMs;
  const opening =
    sinceOpen !== null && sinceOpen >= 0 && sinceOpen < settings.openWideningMs
      ? settings.openWideningBps * (1 - sinceOpen / settings.openWideningMs)
      : 0;
  return (
    market.settings.baseHalfSpreadBps +
    Math.max(market.volatilityBps, 0) * settings.volatilityShare +
    opening
  );
};

const priceOf = (side: Side, market: MarketInput, spreadBps: number): bigint => {
  const offset = maxBigInt(
    (market.markPrice * toMilli(spreadBps) + BPS_MILLI_DENOMINATOR - 1n) / BPS_MILLI_DENOMINATOR,
    1n,
  );
  return side === "buy"
    ? roundDownToStep(market.markPrice - offset, market.tickSize)
    : roundUpToStep(market.markPrice + offset, market.tickSize);
};

/** Equal levels, as many as the settings allow while each one is still at least the minimum order. */
const ladderOf = (draft: SideDraft, total: bigint, settings: GlobalSettings): SidePlan => {
  const { side, market } = draft;
  const baseSpread = widenedSpreadBps(market, settings) + draft.extraSpreadBps;
  for (let levels = market.settings.levels; levels >= 1; levels -= 1) {
    const size = roundDownToStep(total / BigInt(levels), market.lotSize);
    const prices = Array.from({ length: levels }, (_, level) =>
      priceOf(side, market, baseSpread + level * settings.levelStepBps),
    );
    const lowest = prices.reduce(minBigInt);
    if (lowest <= 0n) continue;
    if (size <= 0n || notionalOf(size, lowest) < market.settings.minOrderNotional) continue;
    return { quotes: prices.map((price): PlannedQuote => ({ side, price, size })) };
  }
  const priced = priceOf(side, market, baseSpread) > 0n;
  return { reason: priced ? "under-minimum" : "no-valid-price" };
};

/** What a side may show in all before the venue's cap on its position and resting orders together. */
const capRoomUnits = (side: Side, market: MarketInput): bigint | null => {
  if (market.positionCap === undefined) return null;
  const held = side === "buy" ? maxBigInt(market.position, 0n) : maxBigInt(-market.position, 0n);
  return maxBigInt(market.positionCap - held, 0n);
};

const planSide = (
  draft: SideDraft,
  scale: { numerator: bigint; denominator: bigint },
  settings: GlobalSettings,
  blocked: NoQuoteReason | null,
): SidePlan => {
  if (blocked === "stopped") return { reason: blocked };
  const room = capRoomUnits(draft.side, draft.market);
  const fitted = (units: bigint): bigint => (room === null ? units : minBigInt(units, room));
  if (blocked !== null) {
    const reducing = fitted(draft.reducing);
    return reducing > 0n ? ladderOf(draft, reducing, settings) : { reason: blocked };
  }
  const adding = (draft.adding * scale.numerator) / scale.denominator;
  const total = fitted(draft.reducing + adding);
  if (total <= 0n) return { reason: room === 0n ? "position-limit" : draft.empty };
  return ladderOf(draft, total, settings);
};

interface Ladders {
  plan: MarketPlan;
  bid: PlannedQuote[];
  ask: PlannedQuote[];
  dropped: number;
}

export const quotesOf = (side: SidePlan): PlannedQuote[] => ("quotes" in side ? side.quotes : []);

const sideAfterCap = (original: SidePlan, kept: PlannedQuote[]): SidePlan =>
  kept.length > 0 ? { quotes: kept } : "reason" in original ? original : { reason: "order-cap" };

/**
 * Takes orders off until no more than `cap` rest. The outermost level goes first; among the sides
 * that reach it, the market that has lost the fewest orders so far, then the highest market id,
 * then the bid before the ask.
 */
const capOrders = (plans: readonly MarketPlan[], cap: number): MarketPlan[] => {
  const ladders = plans.map((plan): Ladders => ({
    plan,
    bid: [...quotesOf(plan.bid)],
    ask: [...quotesOf(plan.ask)],
    dropped: 0,
  }));
  let total = ladders.reduce((sum, { bid, ask }) => sum + bid.length + ask.length, 0);
  while (total > cap) {
    const outermost = Math.max(...ladders.map(({ bid, ask }) => Math.max(bid.length, ask.length)));
    let pick: { entry: Ladders; side: PlannedQuote[] } | null = null;
    for (const entry of ladders) {
      const side = entry.bid.length === outermost ? entry.bid : entry.ask;
      if (side.length !== outermost) continue;
      if (pick === null || entry.dropped <= pick.entry.dropped) pick = { entry, side };
    }
    if (pick === null) break;
    pick.side.pop();
    pick.entry.dropped += 1;
    total -= 1;
  }
  return ladders.map(({ plan, bid, ask }) => ({
    marketId: plan.marketId,
    bid: sideAfterCap(plan.bid, bid),
    ask: sideAfterCap(plan.ask, ask),
  }));
};

/**
 * The quotes for every market from one budget. A side's size is what the maker could take if only
 * that side filled: exposure-increasing units never pass the margin headroom left after the kept-free
 * share, and units that cut an open position are never cut. Past the soft zone the adding units
 * shrink by the same share in every market, and by one more share if their total passes the cap.
 * A market at its position limit quotes only the side that cuts the position. Never more than
 * `maxOrders` (`MAX_RESTING_ORDERS` unless a caller already has orders standing) orders in all, the
 * outermost levels dropped first. A side never shows more than the venue's position cap leaves.
 */
export const planQuotes = (
  account: MakerAccount,
  markets: readonly MarketInput[],
  settings: GlobalSettings = DEFAULT_GLOBAL_SETTINGS,
  maxOrders: number = MAX_RESTING_ORDERS,
): MarketPlan[] => {
  const budget = budgetOf(account, markets, settings);
  const ordered = [...markets].sort((a, b) => a.marketId - b.marketId);
  const drafts = ordered.map((market) => ({
    market,
    blocked: blockReason(market, settings),
    bid: draftSide("buy", market, budget, settings),
    ask: draftSide("sell", market, budget, settings),
  }));
  const quotedTotal = drafts
    .filter(({ blocked }) => blocked === null)
    .reduce(
      (sum, { market, bid, ask }) =>
        sum +
        notionalOf(
          settings.countWorstSideOnly ? maxBigInt(bid.adding, ask.adding) : bid.adding + ask.adding,
          market.markPrice,
        ),
      0n,
    );
  const scale =
    quotedTotal > settings.maxTotalQuoted
      ? { numerator: settings.maxTotalQuoted, denominator: quotedTotal }
      : { numerator: 1n, denominator: 1n };
  const plans = drafts.map(({ market, blocked, bid, ask }) => ({
    marketId: market.marketId,
    bid: planSide(bid, scale, settings, blocked),
    ask: planSide(ask, scale, settings, blocked),
  }));
  return capOrders(plans, Math.max(maxOrders, 0));
};
