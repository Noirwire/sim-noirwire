import { describe, expect, it } from "vitest";
import { SCALE, absBigInt } from "../src/engine/money.js";
import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_MARKET_SETTINGS,
  MAX_RESTING_ORDERS,
  planQuotes,
  type MarketInput,
  type MarketPlan,
} from "../src/markets/quote-plan.js";
import {
  type KeptOrders,
  type SharedPlanInput,
  jointWorstCase,
  fitsLimits,
  planShared,
} from "../src/markets/shared-plan.js";
import {
  MAKER,
  elevenMarkets,
  marketInput,
  notionalAtMark,
  planOf,
  quotesOf,
  seededRandom,
  sizeOf,
  usdc,
} from "./quote-plan-helpers.js";

const MARK = usdc(100);
const units = (amount: number): bigint => BigInt(Math.round(amount * 1_000_000));

const ordersIn = (plans: readonly MarketPlan[]): number =>
  plans.reduce((sum, plan) => sum + quotesOf(plan.bid).length + quotesOf(plan.ask).length, 0);

/** The planner's own answer for eleven flat markets, worst case over every market at once. */
const worstOf = (markets: readonly MarketInput[], plans: readonly MarketPlan[]): bigint =>
  jointWorstCase(markets, plans, []);

describe("what the plain planner leaves to the caller", () => {
  it("shows eleven flat markets far more than the seat could carry if they all filled", () => {
    const markets = elevenMarkets();
    const plans = planQuotes(MAKER, markets);
    const capacity = MAKER.equity * 5n;
    expect(worstOf(markets, plans)).toBeGreaterThan(capacity * 2n);
  });

  it("is held inside the margin capacity once the total it may add is the headroom", () => {
    const markets = elevenMarkets();
    const plans = planShared({ account: MAKER, markets, kept: [], otherOrders: 0 });
    const capacity = MAKER.equity * 5n;
    const worst = worstOf(markets, plans);
    expect(worst).toBeLessThanOrEqual((capacity * 9n) / 10n);
    expect(worst).toBeGreaterThan((capacity * 8n) / 10n);
    expect(ordersIn(plans)).toBeLessThanOrEqual(MAX_RESTING_ORDERS);
  });
});

describe("the venue's cap on a side's position and resting orders", () => {
  it("cuts a side to what the cap leaves, counting the position on that side", () => {
    const capped = marketInput(0, { positionCap: units(2), position: units(1.5) });
    const plans = planQuotes(MAKER, [capped]);
    expect(sizeOf(planOf(plans, 0).bid)).toBeLessThanOrEqual(units(0.5));
    expect(sizeOf(planOf(plans, 0).ask)).toBeLessThanOrEqual(units(2));
  });

  it("shows nothing on a side the cap has no room on", () => {
    const full = marketInput(0, { positionCap: units(1), position: units(1) });
    const plans = planQuotes(MAKER, [full]);
    expect(quotesOf(planOf(plans, 0).bid)).toHaveLength(0);
    expect(sizeOf(planOf(plans, 0).ask)).toBeGreaterThan(0n);
  });

  it("leaves a market without a cap as it was", () => {
    const plain = [marketInput(0), marketInput(1, { position: units(3) })];
    expect(planQuotes(MAKER, plain)).toEqual(planQuotes(MAKER, plain, DEFAULT_GLOBAL_SETTINGS));
  });
});

describe("the order limit with orders already standing", () => {
  it("plans within what the standing orders leave", () => {
    const plans = planQuotes(MAKER, elevenMarkets(), DEFAULT_GLOBAL_SETTINGS, 20);
    expect(ordersIn(plans)).toBe(20);
  });

  it("plans nothing at all with no room", () => {
    expect(ordersIn(planQuotes(MAKER, elevenMarkets(), DEFAULT_GLOBAL_SETTINGS, 0))).toBe(0);
    expect(ordersIn(planQuotes(MAKER, elevenMarkets(), DEFAULT_GLOBAL_SETTINGS, -4))).toBe(0);
  });

  it("takes standing orders and orders elsewhere off the limit of 56", () => {
    const kept: KeptOrders[] = [
      {
        marketId: 3,
        orders: Array.from({ length: 6 }, (_, at) => ({
          side: at % 2 === 0 ? ("buy" as const) : ("sell" as const),
          size: units(0.1),
        })),
      },
    ];
    const plans = planShared({ account: MAKER, markets: elevenMarkets(), kept, otherOrders: 4 });
    expect(ordersIn(plans)).toBeLessThanOrEqual(MAX_RESTING_ORDERS - 6 - 4);
    expect(quotesOf(planOf(plans, 3).bid)).toHaveLength(0);
    expect(quotesOf(planOf(plans, 3).ask)).toHaveLength(0);
  });
});

describe("margin that standing orders already claim", () => {
  it("takes what a kept order could add to its position off the room of the others", () => {
    const markets = elevenMarkets();
    const free = planShared({ account: MAKER, markets, kept: [], otherOrders: 0 });
    const kept: KeptOrders[] = [{ marketId: 0, orders: [{ side: "buy", size: units(20) }] }];
    const claimed = planShared({ account: MAKER, markets, kept, otherOrders: 0 });
    const total = (plans: readonly MarketPlan[]): bigint =>
      plans.reduce((sum, plan) => sum + sizeOf(plan.bid) + sizeOf(plan.ask), 0n);
    expect(total(claimed)).toBeLessThan(total(free));
    const claimedWorst = jointWorstCase(markets, claimed, kept);
    expect(claimedWorst).toBeLessThanOrEqual((MAKER.equity * 5n * 9n) / 10n);
    expect(notionalAtMark(units(20), MARK)).toBe(usdc(2_000));
  });

  it("shows nothing that adds once the seat's positions alone pass its capacity", () => {
    const heavy = [marketInput(0, { position: units(40) }), marketInput(1)];
    const plans = planShared({ account: MAKER, markets: heavy, kept: [], otherOrders: 0 });
    expect(quotesOf(planOf(plans, 0).bid)).toHaveLength(0);
    expect(quotesOf(planOf(plans, 1).bid)).toHaveLength(0);
    expect(quotesOf(planOf(plans, 1).ask)).toHaveLength(0);
    expect(sizeOf(planOf(plans, 0).ask)).toBeLessThanOrEqual(units(40));
  });
});

describe("the minimum order notional", () => {
  it("never shows an ask level under it even where only its further levels reach it", () => {
    const market = marketInput(0, {
      markPrice: usdc(100),
      lotSize: 1n,
      tickSize: 1n,
      settings: { ...DEFAULT_MARKET_SETTINGS, sizePerSide: usdc(2.995), levels: 3 },
    });
    const plans = planQuotes({ equity: usdc(10_000), maxLeverage: 5 }, [market]);
    for (const quote of [...quotesOf(planOf(plans, 0).bid), ...quotesOf(planOf(plans, 0).ask)]) {
      expect(notionalAtMark(quote.size, quote.price)).toBeGreaterThanOrEqual(SCALE);
    }
  });
});

interface Case extends SharedPlanInput {
  capacity: bigint;
}

const SESSIONS = [false, false, false, true] as const;

const randomCase = (seed: number): Case => {
  const random = seededRandom(seed);
  const pick = (low: number, high: number): number => low + random() * (high - low);
  const count = 1 + Math.floor(random() * 11);
  const markets = Array.from({ length: count }, (_, marketId): MarketInput => {
    const mark = usdc(Math.exp(pick(Math.log(0.5), Math.log(100_000))));
    const lot = BigInt(Math.max(1, Math.round(pick(1, 5_000))));
    const tick = BigInt(Math.max(1, Math.round(pick(1, 2_000_000))));
    const position = (BigInt(Math.round(pick(-1, 1) * pick(0, 2_000) * 1_000_000)) / lot) * lot;
    return {
      marketId,
      markPrice: mark,
      priceAgeMs: 0,
      session: "open",
      position: random() < 0.4 ? 0n : position,
      volatilityBps: pick(0, 80),
      sinceOpenMs: null,
      tickSize: tick,
      lotSize: lot,
      stopped: SESSIONS[Math.floor(random() * SESSIONS.length)]!,
      ...(random() < 0.5 ? { positionCap: BigInt(Math.round(pick(10_000, 50_000_000))) } : {}),
      settings: {
        ...DEFAULT_MARKET_SETTINGS,
        sizePerSide: usdc(pick(5, 900)),
        levels: 1 + Math.floor(random() * 5),
        maxPosition: usdc(pick(20, 2_000)),
      },
    };
  });
  const account = { equity: usdc(pick(20, 1_000)), maxLeverage: Math.round(pick(1, 5)) };
  const otherOrders = random() < 0.3 ? Math.floor(pick(0, 12)) : 0;
  const attempts: KeptOrders[] = markets.flatMap((market) =>
    random() < 0.25
      ? [
          {
            marketId: market.marketId,
            orders: Array.from({ length: 1 + Math.floor(random() * 6) }, () => ({
              side: random() < 0.5 ? ("buy" as const) : ("sell" as const),
              size: (BigInt(Math.round(pick(0, 5) * 1_000_000)) / market.lotSize) * market.lotSize,
            })),
          },
        ]
      : [],
  );
  const kept: KeptOrders[] = [];
  for (const attempt of attempts) {
    if (fitsLimits({ account, markets, kept: [...kept, attempt], otherOrders }, [])) {
      kept.push(attempt);
    }
  }
  return {
    account,
    markets,
    kept,
    otherOrders,
    capacity: account.equity * BigInt(account.maxLeverage),
  };
};

const SEEDS = Array.from({ length: 400 }, (_, index) => index + 1);

describe("the shared plan over many random seats", () => {
  it("never rests more than 56 orders counting the ones that stay and the ones elsewhere", () => {
    for (const seed of SEEDS) {
      const input = randomCase(seed);
      const plans = planShared(input);
      const standing = input.kept.reduce((sum, entry) => sum + entry.orders.length, 0);
      expect(ordersIn(plans) + standing + input.otherOrders, `seed ${seed}`).toBeLessThanOrEqual(
        MAX_RESTING_ORDERS,
      );
    }
  });

  it("never lets every order fill at once past the seat's equity times its leverage", () => {
    for (const seed of SEEDS) {
      const input = randomCase(seed);
      const plans = planShared(input);
      const held = input.markets.reduce(
        (sum, market) => sum + notionalAtMark(absBigInt(market.position), market.markPrice),
        0n,
      );
      const limit = input.capacity > held ? input.capacity : held;
      expect(jointWorstCase(input.markets, plans, input.kept), `seed ${seed}`).toBeLessThanOrEqual(
        limit,
      );
    }
  });

  it("keeps every side inside the position cap and the position limit", () => {
    for (const seed of SEEDS) {
      const input = randomCase(seed);
      for (const plan of planShared(input)) {
        const market = input.markets.find((entry) => entry.marketId === plan.marketId)!;
        const bids = sizeOf(plan.bid);
        const asks = sizeOf(plan.ask);
        const longHeld = market.position > 0n ? market.position : 0n;
        const shortHeld = market.position < 0n ? -market.position : 0n;
        if (market.positionCap !== undefined) {
          expect(longHeld + bids, `seed ${seed} market ${plan.marketId} bids`).toBeLessThanOrEqual(
            market.positionCap > longHeld ? market.positionCap : longHeld,
          );
          expect(shortHeld + asks, `seed ${seed} market ${plan.marketId} asks`).toBeLessThanOrEqual(
            market.positionCap > shortHeld ? market.positionCap : shortHeld,
          );
        }
        const limit = market.settings.maxPosition;
        const reach = (position: bigint): bigint =>
          notionalAtMark(absBigInt(position), market.markPrice);
        const alreadyOver = (position: bigint): boolean => reach(position) > limit;
        for (const after of [market.position + bids, market.position - asks]) {
          const grows = absBigInt(after) > absBigInt(market.position);
          if (grows)
            expect(reach(after), `seed ${seed} market ${plan.marketId}`).toBeLessThanOrEqual(limit);
          else if (alreadyOver(market.position))
            expect(absBigInt(after)).toBeLessThanOrEqual(absBigInt(market.position));
        }
      }
    }
  });

  it("puts every order on its market's grid and above the minimum notional", () => {
    for (const seed of SEEDS) {
      const input = randomCase(seed);
      for (const plan of planShared(input)) {
        const market = input.markets.find((entry) => entry.marketId === plan.marketId)!;
        for (const quote of [...quotesOf(plan.bid), ...quotesOf(plan.ask)]) {
          expect(quote.price % market.tickSize, `seed ${seed}`).toBe(0n);
          expect(quote.size % market.lotSize, `seed ${seed}`).toBe(0n);
          expect(quote.size, `seed ${seed}`).toBeGreaterThan(0n);
          expect(notionalAtMark(quote.size, quote.price), `seed ${seed}`).toBeGreaterThanOrEqual(
            DEFAULT_GLOBAL_SETTINGS.minOrderNotional,
          );
        }
      }
    }
  });

  it("gives a stopped market and a market with orders that stay no new quotes", () => {
    for (const seed of SEEDS) {
      const input = randomCase(seed);
      const keptIds = new Set(input.kept.map((entry) => entry.marketId));
      for (const plan of planShared(input)) {
        const market = input.markets.find((entry) => entry.marketId === plan.marketId)!;
        if (!market.stopped && !keptIds.has(plan.marketId)) continue;
        expect(quotesOf(plan.bid)).toHaveLength(0);
        expect(quotesOf(plan.ask)).toHaveLength(0);
      }
    }
  });
});
