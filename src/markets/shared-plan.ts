import { SCALE, absBigInt, maxBigInt } from "../engine/money.js";
import {
  DEFAULT_GLOBAL_SETTINGS,
  MAX_RESTING_ORDERS,
  budgetOf,
  planQuotes,
  type GlobalSettings,
  type MakerAccount,
  type MarketInput,
  type MarketPlan,
  type PlannedQuote,
  type SidePlan,
} from "./quote-plan.js";

/** A resting order that stays on the book through the cycle: the plan works around it. */
export interface StandingOrder {
  side: "buy" | "sell";
  size: bigint;
}

/** The orders of one market that stay where they are: never replaced, so they count against every limit. */
export interface KeptOrders {
  marketId: number;
  orders: readonly StandingOrder[];
}

export interface SharedPlanInput {
  account: MakerAccount;
  /** Every market with a position or a quote to give, each valued at the price in `markPrice`. */
  markets: readonly MarketInput[];
  /** Markets whose orders stay: they get no new quotes, and what they hold is taken off the budget. */
  kept: readonly KeptOrders[];
  /** Orders on the seat in markets outside `markets`: they use up the order limit and nothing else. */
  otherOrders: number;
}

const notionalOf = (units: bigint, price: bigint): bigint => (units * price) / SCALE;

const unitsIn = (quotes: readonly { side: string; size: bigint }[], side: string): bigint =>
  quotes.filter((quote) => quote.side === side).reduce((sum, quote) => sum + quote.size, 0n);

/**
 * The notional a market can reach if every resting order on one side fills: the larger of the
 * position after all its bids fill and after all its asks fill, at `price`.
 */
export const worstCaseNotional = (
  position: bigint,
  bidUnits: bigint,
  askUnits: bigint,
  price: bigint,
): bigint => {
  const bought = absBigInt(position + bidUnits);
  const sold = absBigInt(position - askUnits);
  return notionalOf(bought > sold ? bought : sold, price);
};

const quotesOf = (side: SidePlan): PlannedQuote[] => ("quotes" in side ? side.quotes : []);

/** The notional the seat's equity carries at its leverage, none for an equity that is gone. */
const capacityOf = (account: MakerAccount): bigint =>
  account.equity > 0n
    ? (account.equity * BigInt(Math.round(account.maxLeverage * 1_000))) / 1_000n
    : 0n;

const heldNotional = (markets: readonly MarketInput[]): bigint =>
  markets.reduce(
    (sum, market) => sum + notionalOf(absBigInt(market.position), market.markPrice),
    0n,
  );

const ordersOf = (plans: readonly MarketPlan[]): number =>
  plans.reduce((sum, plan) => sum + quotesOf(plan.bid).length + quotesOf(plan.ask).length, 0);

const standingTotal = (kept: readonly KeptOrders[]): number =>
  kept.reduce((sum, entry) => sum + entry.orders.length, 0);

/** What the orders that stay claim beyond their market's position. */
const reservedBy = (markets: readonly MarketInput[], kept: readonly KeptOrders[]): bigint =>
  kept.reduce((sum, entry) => {
    const market = markets.find((candidate) => candidate.marketId === entry.marketId);
    if (!market) return sum;
    const worst = worstCaseNotional(
      market.position,
      unitsIn(entry.orders, "buy"),
      unitsIn(entry.orders, "sell"),
      market.markPrice,
    );
    return sum + maxBigInt(worst - notionalOf(absBigInt(market.position), market.markPrice), 0n);
  }, 0n);

/** The worst-case notional over all markets, the planned quotes and the orders that stay included. */
export const jointWorstCase = (
  markets: readonly MarketInput[],
  plans: readonly MarketPlan[],
  kept: readonly KeptOrders[],
): bigint =>
  markets.reduce((sum, market) => {
    const plan = plans.find((entry) => entry.marketId === market.marketId);
    const stay = kept.find((entry) => entry.marketId === market.marketId)?.orders ?? [];
    const bids = unitsIn(stay, "buy") + unitsIn(plan ? quotesOf(plan.bid) : [], "buy");
    const asks = unitsIn(stay, "sell") + unitsIn(plan ? quotesOf(plan.ask) : [], "sell");
    return sum + worstCaseNotional(market.position, bids, asks, market.markPrice);
  }, 0n);

/**
 * Takes the outermost level off the side that adds the most until the worst case fits `limit`. The
 * plan is built to fit already, so this only ever acts on a plan that was not.
 */
const trimToLimit = (
  markets: readonly MarketInput[],
  plans: MarketPlan[],
  kept: readonly KeptOrders[],
  limit: bigint,
): MarketPlan[] => {
  const sideOf = (original: SidePlan, quotes: PlannedQuote[]): SidePlan => {
    if (quotes.length === quotesOf(original).length) return original;
    return quotes.length > 0 ? { quotes } : { reason: "order-cap" };
  };
  const working = plans.map((plan) => ({
    plan,
    bid: [...quotesOf(plan.bid)],
    ask: [...quotesOf(plan.ask)],
  }));
  const current = (): MarketPlan[] =>
    working.map(({ plan, bid, ask }) => ({
      marketId: plan.marketId,
      bid: sideOf(plan.bid, bid),
      ask: sideOf(plan.ask, ask),
    }));
  while (jointWorstCase(markets, current(), kept) > limit) {
    let pick: { quotes: PlannedQuote[]; weight: bigint } | null = null;
    for (const { plan, bid, ask } of working) {
      const market = markets.find((candidate) => candidate.marketId === plan.marketId);
      if (!market) continue;
      for (const quotes of [bid, ask]) {
        const last = quotes[quotes.length - 1];
        if (!last) continue;
        const weight = notionalOf(last.size, market.markPrice);
        if (pick === null || weight > pick.weight) pick = { quotes, weight };
      }
    }
    if (pick === null) break;
    pick.quotes.pop();
  }
  return current();
};

/**
 * One plan for every market from one budget, with some orders already on the book. Orders that
 * stay (`kept`) and orders elsewhere on the seat use up their share of the order limit first, and
 * what the kept orders could add to a position is taken off the margin capacity; a market with kept
 * orders gets no new quotes. The planner's soft-zone and kept-free rules then apply as they always
 * do, and the total the quotes may add is held to the headroom itself, so that all of them filling
 * together never carries the seat past its margin capacity. A seat whose positions alone already
 * pass its capacity is shown nothing that adds to them.
 */
export const planShared = (
  input: SharedPlanInput,
  settings: GlobalSettings = DEFAULT_GLOBAL_SETTINGS,
): MarketPlan[] => {
  const { account, kept } = input;
  const keptIds = new Set(kept.map((entry) => entry.marketId));
  const markets = input.markets.map((market) =>
    keptIds.has(market.marketId) ? { ...market, stopped: true } : market,
  );
  const reserved = reservedBy(markets, kept);
  const reserving: MakerAccount = { ...account, reserved };
  const { headroom } = budgetOf(reserving, markets, settings);
  const capped: GlobalSettings = {
    ...settings,
    maxTotalQuoted: headroom < settings.maxTotalQuoted ? headroom : settings.maxTotalQuoted,
    countWorstSideOnly: true,
  };
  const orderRoom = MAX_RESTING_ORDERS - standingTotal(kept) - input.otherOrders;
  const plans = planQuotes(reserving, markets, capped, orderRoom);
  return trimToLimit(
    markets,
    plans,
    kept,
    maxBigInt(capacityOf(account), heldNotional(markets) + reserved),
  );
};

/**
 * Whether the orders that stay together with `plans` are inside the limits: no more orders than
 * the limit allows, and no worse a case over all markets than the seat's equity times its leverage
 * (or, for a seat past that already, than its positions alone).
 */
export const fitsLimits = (input: SharedPlanInput, plans: readonly MarketPlan[]): boolean => {
  const { account, markets, kept } = input;
  if (ordersOf(plans) + standingTotal(kept) + input.otherOrders > MAX_RESTING_ORDERS) return false;
  return (
    jointWorstCase(markets, plans, kept) <= maxBigInt(capacityOf(account), heldNotional(markets))
  );
};
