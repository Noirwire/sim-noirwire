import { describe, expect, it } from "vitest";
import { absBigInt } from "../src/engine/money.js";
import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_MARKET_SETTINGS,
  planQuotes,
  type MakerAccount,
  type MarketInput,
  type MarketPlan,
  type SidePlan,
} from "../src/markets/quote-plan.js";
import {
  exposureOf,
  marketInput,
  notionalAtMark,
  plainJson,
  planOf,
  quotesOf,
  seededRandom,
  sizeOf,
  usdc,
} from "./quote-plan-helpers.js";

const SESSIONS = ["open", "open", "open", "closed", "reopening"] as const;

const randomCase = (seed: number): { account: MakerAccount; markets: MarketInput[] } => {
  const random = seededRandom(seed);
  const pick = (low: number, high: number): number => low + random() * (high - low);
  const count = 1 + Math.floor(random() * 11);
  const markets = Array.from({ length: count }, (_, marketId): MarketInput => {
    const mark = usdc(pick(0.5, 5_000));
    const position = BigInt(Math.round(pick(-1, 1) * pick(0, 15) * 1_000_000));
    return {
      marketId,
      markPrice: mark,
      priceAgeMs: pick(0, 15_000),
      session: SESSIONS[Math.floor(random() * SESSIONS.length)]!,
      position: random() < 0.4 ? 0n : position,
      volatilityBps: pick(0, 80),
      sinceOpenMs: random() < 0.3 ? pick(0, 3_600_000) : null,
      tickSize: BigInt(Math.round(pick(1, 100))) * 100n,
      lotSize: BigInt(Math.round(pick(1, 50))) * 100n,
      stopped: random() < 0.05,
      settings: {
        ...DEFAULT_MARKET_SETTINGS,
        sizePerSide: usdc(pick(5, 900)),
        levels: 1 + Math.floor(random() * 4),
        maxPosition: usdc(pick(100, 2_000)),
      },
    };
  });
  return { account: { equity: usdc(pick(50, 900)), maxLeverage: 5 }, markets };
};

const SEEDS = Array.from({ length: 300 }, (_, index) => index + 1);

const ordersIn = (plans: readonly MarketPlan[]): number =>
  plans.reduce((sum, plan) => sum + quotesOf(plan.bid).length + quotesOf(plan.ask).length, 0);

const sides = (plan: MarketPlan): [string, SidePlan][] => [
  ["buy", plan.bid],
  ["sell", plan.ask],
];

describe("the plan over many random books", () => {
  it("never lets one fill of any planned side break the leverage limit", () => {
    for (const seed of SEEDS) {
      const { account, markets } = randomCase(seed);
      const capacity = account.equity * 5n;
      const used = exposureOf(markets);
      for (const plan of planQuotes(account, markets)) {
        const market = markets.find((entry) => entry.marketId === plan.marketId)!;
        for (const [side, quotes] of sides(plan)) {
          const filled = market.position + (side === "buy" ? 1n : -1n) * sizeOf(quotes);
          const after =
            used -
            notionalAtMark(absBigInt(market.position), market.markPrice) +
            notionalAtMark(absBigInt(filled), market.markPrice);
          const ceiling = capacity > used ? capacity : used;
          expect(after, `seed ${seed} market ${plan.marketId} ${side}`).toBeLessThanOrEqual(
            ceiling + 1n,
          );
        }
      }
    }
  });

  it("gives the same plan whatever the order of the markets", () => {
    for (const seed of SEEDS) {
      const { account, markets } = randomCase(seed);
      const random = seededRandom(seed + 10_000);
      const shuffled = [...markets].sort(() => random() - 0.5);
      expect(plainJson(planQuotes(account, shuffled)), `seed ${seed}`).toBe(
        plainJson(planQuotes(account, markets)),
      );
    }
  });

  it("keeps every quote a whole number of ticks and lots, above the minimum, around the mark", () => {
    for (const seed of SEEDS) {
      const { account, markets } = randomCase(seed);
      for (const plan of planQuotes(account, markets)) {
        const market = markets.find((entry) => entry.marketId === plan.marketId)!;
        for (const quote of [...quotesOf(plan.bid), ...quotesOf(plan.ask)]) {
          expect(quote.price % market.tickSize).toBe(0n);
          expect(quote.size % market.lotSize).toBe(0n);
          expect(notionalAtMark(quote.size, quote.price)).toBeGreaterThanOrEqual(1_000_000n);
        }
        const bid = quotesOf(plan.bid)[0];
        const ask = quotesOf(plan.ask)[0];
        if (bid) expect(bid.price).toBeLessThan(market.markPrice);
        if (ask) expect(ask.price).toBeGreaterThan(market.markPrice);
        if (bid && ask) expect(bid.price).toBeLessThan(ask.price);
      }
    }
  });

  it("never plans a side that adds exposure in a market that cannot be quoted", () => {
    for (const seed of SEEDS) {
      const { account, markets } = randomCase(seed);
      for (const plan of planQuotes(account, markets)) {
        const market = markets.find((entry) => entry.marketId === plan.marketId)!;
        const unquotable = market.stopped || market.session !== "open";
        const stale = market.priceAgeMs > 10_000;
        if (!unquotable && !stale) continue;
        const growing = market.position >= 0n ? plan.bid : plan.ask;
        const growingSide = market.position === 0n ? [plan.bid, plan.ask] : [growing];
        for (const side of growingSide) expect(quotesOf(side)).toHaveLength(0);
        const reducible = absBigInt(market.position);
        const reducing = market.position > 0n ? plan.ask : plan.bid;
        expect(sizeOf(reducing), `seed ${seed} market ${plan.marketId}`).toBeLessThanOrEqual(
          reducible,
        );
      }
    }
  });

  it("never plans more than 56 orders", () => {
    for (const seed of SEEDS) {
      const { account, markets } = randomCase(seed);
      expect(ordersIn(planQuotes(account, markets)), `seed ${seed}`).toBeLessThanOrEqual(56);
    }
    const crowded = Array.from({ length: 40 }, (_, id) => marketInput(id));
    const rich = { equity: usdc(1_000_000), maxLeverage: 5 };
    expect(ordersIn(planQuotes(rich, crowded))).toBeLessThanOrEqual(56);
  });

  it("marks no order reduce-only", () => {
    for (const seed of SEEDS) {
      const { account, markets } = randomCase(seed);
      for (const plan of planQuotes(account, markets)) {
        for (const quote of [...quotesOf(plan.bid), ...quotesOf(plan.ask)]) {
          expect(Object.keys(quote).sort()).toEqual(["price", "side", "size"]);
        }
      }
    }
  });

  it("quotes only the reducing side, no larger than the position, at or beyond the position limit", () => {
    for (const seed of SEEDS) {
      const { account, markets } = randomCase(seed);
      for (const plan of planQuotes(account, markets)) {
        const market = markets.find((entry) => entry.marketId === plan.marketId)!;
        const held = notionalAtMark(absBigInt(market.position), market.markPrice);
        if (market.position === 0n || held < market.settings.maxPosition) continue;
        const [growing, reducing] =
          market.position > 0n ? [plan.bid, plan.ask] : [plan.ask, plan.bid];
        expect(quotesOf(growing), `seed ${seed} market ${plan.marketId}`).toHaveLength(0);
        expect(sizeOf(reducing), `seed ${seed} market ${plan.marketId}`).toBeLessThanOrEqual(
          absBigInt(market.position),
        );
      }
    }
  });

  it("keeps the exposure-increasing notional inside the total cap", () => {
    const capped = { ...DEFAULT_GLOBAL_SETTINGS, maxTotalQuoted: usdc(1_500) };
    for (const seed of SEEDS) {
      const { account, markets } = randomCase(seed);
      for (const settings of [DEFAULT_GLOBAL_SETTINGS, capped]) {
        let adding = 0n;
        for (const plan of planQuotes(account, markets, settings)) {
          const market = markets.find((entry) => entry.marketId === plan.marketId)!;
          const buyReducible = market.position < 0n ? -market.position : 0n;
          const sellReducible = market.position > 0n ? market.position : 0n;
          const over = (size: bigint, reducible: bigint): bigint =>
            size > reducible ? size - reducible : 0n;
          const units =
            over(sizeOf(plan.bid), buyReducible) + over(sizeOf(plan.ask), sellReducible);
          adding += notionalAtMark(units, market.markPrice);
        }
        expect(adding, `seed ${seed}`).toBeLessThanOrEqual(settings.maxTotalQuoted + 22n);
      }
    }
  });

  it("shows more exposure-increasing size as the equity, and so the headroom, grows", () => {
    for (const seed of SEEDS) {
      const { markets } = randomCase(seed);
      const adding = (equity: bigint): bigint =>
        planQuotes({ equity, maxLeverage: 5 }, markets).reduce((total, plan) => {
          const market = markets.find((entry) => entry.marketId === plan.marketId)!;
          const buyReducible = market.position < 0n ? -market.position : 0n;
          const sellReducible = market.position > 0n ? market.position : 0n;
          const over = (size: bigint, reducible: bigint): bigint =>
            size > reducible ? size - reducible : 0n;
          return (
            total + over(sizeOf(plan.bid), buyReducible) + over(sizeOf(plan.ask), sellReducible)
          );
        }, 0n);
      let previous = 0n;
      for (let equity = 50; equity <= 900; equity += 50) {
        const now = adding(usdc(equity));
        expect(now, `seed ${seed} equity ${equity}`).toBeGreaterThanOrEqual(
          previous - 4n * 100n * 50n,
        );
        previous = now;
      }
    }
  });

  it("leaves a reducing quote in place whatever the headroom", () => {
    for (const seed of SEEDS) {
      const { markets } = randomCase(seed);
      const starved = planQuotes({ equity: 1n, maxLeverage: 5 }, markets);
      for (const market of markets) {
        const plan = planOf(starved, market.marketId);
        const reducing = market.position > 0n ? plan.ask : plan.bid;
        const held = absBigInt(market.position);
        const wanted = (market.settings.sizePerSide * 1_000_000n) / market.markPrice;
        const reducible = held < wanted ? held : wanted;
        const wholeLots = reducible - (reducible % market.lotSize);
        const quotable = notionalAtMark(wholeLots, market.markPrice) >= 2_000_000n;
        if (market.stopped || !quotable) continue;
        expect(quotesOf(reducing).length, `seed ${seed} market ${market.marketId}`).toBeGreaterThan(
          0,
        );
      }
    }
  });
});
