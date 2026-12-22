import { describe, expect, it } from "vitest";
import { SCALE } from "../src/engine/money.js";
import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_MARKET_SETTINGS,
  MAX_RESTING_ORDERS,
  planQuotes,
  type MarketPlan,
  type SidePlan,
} from "../src/markets/quote-plan.js";
import {
  MAKER,
  elevenMarkets,
  marketInput,
  notionalAtMark,
  planOf,
  quotesOf,
  sizeOf,
  usdc,
} from "./quote-plan-helpers.js";

const MARK = usdc(100);
const units = (amount: number): bigint => usdc(amount);

describe("a flat maker with one budget", () => {
  it("shows the configured size on both sides of nine markets at once", () => {
    const plans = planQuotes(MAKER, elevenMarkets().slice(0, 9));
    expect(plans).toHaveLength(9);
    for (const plan of plans) {
      for (const side of [plan.bid, plan.ask]) {
        const shown = notionalAtMark(sizeOf(side), MARK);
        expect(shown).toBeGreaterThan(usdc(599));
        expect(shown).toBeLessThanOrEqual(usdc(600));
      }
    }
  });

  it("splits a side into the configured number of levels, each further from the mark", () => {
    const [plan] = planQuotes(MAKER, [marketInput(0)]);
    const bids = quotesOf(plan!.bid);
    expect(bids).toHaveLength(3);
    expect(bids[0]!.price).toBeGreaterThan(bids[1]!.price);
    expect(bids[1]!.price).toBeGreaterThan(bids[2]!.price);
  });

  it("shows only reducing quotes once all the margin is used", () => {
    const held = elevenMarkets({ position: units(3) }).slice(0, 10);
    const plans = planQuotes(MAKER, held);
    for (const plan of plans) {
      expect(plan.bid).toEqual({ reason: "no-headroom" });
      expect(sizeOf(plan.ask)).toBeGreaterThan(units(2.99));
      expect(sizeOf(plan.ask)).toBeLessThanOrEqual(units(3));
    }
  });

  it("keeps a reducing quote at full size when there is no headroom at all", () => {
    const held = [marketInput(0, { position: units(30) })];
    const [plan] = planQuotes(MAKER, held);
    expect(plan!.bid).toEqual({ reason: "no-headroom" });
    expect(notionalAtMark(sizeOf(plan!.ask), MARK)).toBeGreaterThan(usdc(599));
  });

  it("shows nothing that adds exposure once the kept-free share is all that is left", () => {
    const keptFree = MAKER.equity * 5n - (MAKER.equity * 5n * 9n) / 10n;
    expect(keptFree).toBe(usdc(300));
    const atEdge = [marketInput(0, { position: units(27) }), marketInput(1)];
    const plans = planQuotes(MAKER, atEdge);
    expect(planOf(plans, 1).bid).toEqual({ reason: "no-headroom" });
    expect(planOf(plans, 1).ask).toEqual({ reason: "no-headroom" });
  });
});

describe("shrinking headroom", () => {
  const shownBid = (position: number): bigint => {
    const markets = [marketInput(0), marketInput(1, { position: units(position) })];
    return sizeOf(planOf(planQuotes(MAKER, markets), 0).bid);
  };

  it("keeps full size outside the soft zone and shrinks smoothly inside it", () => {
    expect(notionalAtMark(shownBid(0), MARK)).toBeGreaterThan(usdc(599));
    const outside = shownBid(10);
    const inside = shownBid(20);
    const deeper = shownBid(24);
    expect(outside).toBe(shownBid(0));
    expect(inside).toBeLessThan(outside);
    expect(deeper).toBeLessThan(inside);
    expect(deeper).toBeGreaterThan(0n);
  });

  it("cuts every market by the same share, whatever the order of the input", () => {
    const markets = [marketInput(5, { position: units(22) }), marketInput(1), marketInput(3)];
    const plans = planQuotes(MAKER, markets);
    expect(sizeOf(planOf(plans, 1).bid)).toBe(sizeOf(planOf(plans, 3).bid));
    expect(sizeOf(planOf(plans, 1).bid)).toBeLessThan(units(5.99));
  });

  it("scales every exposure-increasing quote together past the total cap", () => {
    const capped = { ...DEFAULT_GLOBAL_SETTINGS, maxTotalQuoted: usdc(6_600) };
    const plans = planQuotes(MAKER, elevenMarkets(), capped);
    const total = plans.reduce(
      (sum, plan) => sum + notionalAtMark(sizeOf(plan.bid) + sizeOf(plan.ask), MARK),
      0n,
    );
    expect(total).toBeLessThanOrEqual(usdc(6_600));
    expect(total).toBeGreaterThan(usdc(5_500));
    expect(sizeOf(planOf(plans, 0).bid)).toBe(sizeOf(planOf(plans, 10).ask));
  });
});

describe("the cap on resting orders", () => {
  const countOf = (plans: readonly MarketPlan[]): number =>
    plans.reduce((sum, plan) => sum + quotesOf(plan.bid).length + quotesOf(plan.ask).length, 0);

  it("wants 66 orders for eleven markets and rests 56 of them", () => {
    const plans = planQuotes(MAKER, elevenMarkets());
    expect(MAX_RESTING_ORDERS).toBe(56);
    expect(countOf(plans)).toBe(56);
  });

  it("drops the outermost bid level of markets 10 down to 1 and nothing from market 0", () => {
    const plans = planQuotes(MAKER, elevenMarkets());
    const levels = (side: SidePlan): number => quotesOf(side).length;
    expect(levels(planOf(plans, 0).bid)).toBe(3);
    expect(levels(planOf(plans, 0).ask)).toBe(3);
    for (let id = 1; id <= 10; id += 1) {
      expect(levels(planOf(plans, id).bid), `market ${id} bid`).toBe(2);
      expect(levels(planOf(plans, id).ask), `market ${id} ask`).toBe(3);
    }
  });

  it("keeps the inner levels exactly as they would be without the cap", () => {
    const capped = planQuotes(MAKER, elevenMarkets());
    const alone = planQuotes(MAKER, [marketInput(10)]);
    expect(quotesOf(planOf(capped, 10).bid)).toEqual(quotesOf(planOf(alone, 10).bid).slice(0, 2));
    expect(quotesOf(planOf(capped, 10).ask)).toEqual(quotesOf(planOf(alone, 10).ask));
  });

  it("takes from the longer ladders first and leaves a one-level ladder whole", () => {
    const short = { ...DEFAULT_MARKET_SETTINGS, levels: 1 };
    const markets = [
      ...elevenMarkets().slice(0, 9),
      marketInput(9, { settings: short }),
      marketInput(10, { settings: short }),
    ];
    const plans = planQuotes(MAKER, markets);
    expect(countOf(plans)).toBe(56);
    expect(quotesOf(planOf(plans, 9).bid)).toHaveLength(1);
    expect(quotesOf(planOf(plans, 10).ask)).toHaveLength(1);
  });

  it("reports an empty side as capped when the cap leaves it nothing", () => {
    const one = { ...DEFAULT_MARKET_SETTINGS, levels: 1 };
    const markets = Array.from({ length: 60 }, (_, id) => marketInput(id, { settings: one }));
    const plans = planQuotes({ equity: usdc(100_000), maxLeverage: 5 }, markets);
    expect(countOf(plans)).toBe(56);
    expect(planOf(plans, 0).bid).toEqual({ reason: "order-cap" });
    expect(quotesOf(planOf(plans, 0).ask)).toHaveLength(1);
    expect(planOf(plans, 59).ask).toEqual({ reason: "order-cap" });
    expect(planOf(plans, 56).ask).toEqual({ reason: "order-cap" });
    expect(quotesOf(planOf(plans, 55).ask)).toHaveLength(1);
  });
});

describe("inventory skew", () => {
  const held = marketInput(0, { position: units(5) });
  const flat = marketInput(0);

  it("prices the growing side further from the mark than the flat maker does", () => {
    const [skewed] = planQuotes(MAKER, [held]);
    const [neutral] = planQuotes(MAKER, [flat]);
    expect(quotesOf(skewed!.bid)[0]!.price).toBeLessThan(quotesOf(neutral!.bid)[0]!.price);
  });

  it("sizes the growing side smaller and leaves the reducing side's price and size alone", () => {
    const [skewed] = planQuotes(MAKER, [held]);
    const [neutral] = planQuotes(MAKER, [flat]);
    expect(sizeOf(skewed!.bid)).toBeLessThan(sizeOf(neutral!.bid));
    expect(quotesOf(skewed!.ask)[0]!.price).toBe(quotesOf(neutral!.ask)[0]!.price);
    expect(sizeOf(skewed!.ask)).toBe(sizeOf(neutral!.ask));
  });

  it("mirrors for a short position", () => {
    const [skewed] = planQuotes(MAKER, [marketInput(0, { position: -units(5) })]);
    const [neutral] = planQuotes(MAKER, [flat]);
    expect(quotesOf(skewed!.ask)[0]!.price).toBeGreaterThan(quotesOf(neutral!.ask)[0]!.price);
    expect(sizeOf(skewed!.ask)).toBeLessThan(sizeOf(neutral!.ask));
  });

  it("stops the growing side at the position limit", () => {
    const atLimit = marketInput(0, { position: units(10) });
    const [plan] = planQuotes(MAKER, [atLimit]);
    expect(plan!.bid).toEqual({ reason: "position-limit" });
    expect(sizeOf(plan!.ask)).toBeGreaterThan(0n);
  });

  it("quotes only the reducing side, no larger than the position, beyond the limit", () => {
    const beyond = marketInput(0, { position: -units(12) });
    const [plan] = planQuotes(MAKER, [beyond]);
    expect(plan!.ask).toEqual({ reason: "position-limit" });
    expect(sizeOf(plan!.bid)).toBeGreaterThan(0n);
    expect(sizeOf(plan!.bid)).toBeLessThanOrEqual(units(6));
  });

  it("does not let a reducing side flip the position past zero at the limit", () => {
    const small = { ...DEFAULT_MARKET_SETTINGS, sizePerSide: usdc(2_000) };
    const [plan] = planQuotes(MAKER, [marketInput(0, { position: units(10), settings: small })]);
    expect(sizeOf(plan!.ask)).toBeLessThanOrEqual(units(10));
  });
});

describe("spread", () => {
  const bidPrice = (overrides = {}): bigint =>
    quotesOf(planQuotes(MAKER, [marketInput(0, overrides)])[0]!.bid)[0]!.price;

  it("is never tighter than the base half-spread", () => {
    const baseOffset = (MARK * 15n) / 10_000n;
    expect(MARK - bidPrice()).toBeGreaterThanOrEqual(baseOffset);
  });

  it("widens with volatility", () => {
    expect(bidPrice({ volatilityBps: 60 })).toBeLessThan(bidPrice({ volatilityBps: 10 }));
  });

  it("widens just after an open and settles back to the base", () => {
    const justOpened = bidPrice({ sinceOpenMs: 6 * 60_000 });
    const later = bidPrice({ sinceOpenMs: 20 * 60_000 });
    const settled = bidPrice({ sinceOpenMs: 40 * 60_000 });
    expect(justOpened).toBeLessThan(later);
    expect(later).toBeLessThan(settled);
    expect(settled).toBe(bidPrice({ sinceOpenMs: null }));
  });
});

describe("markets that cannot be quoted", () => {
  it("gives a closed market with no position nothing on either side", () => {
    const [plan] = planQuotes(MAKER, [marketInput(0, { session: "closed" })]);
    expect(plan).toEqual({
      marketId: 0,
      bid: { reason: "closed-session" },
      ask: { reason: "closed-session" },
    });
  });

  it("gives a reopening market only the reducing side, no larger than the position", () => {
    const [plan] = planQuotes(MAKER, [
      marketInput(0, { session: "reopening", position: units(5) }),
    ]);
    expect(plan!.bid).toEqual({ reason: "reopening" });
    expect(quotesOf(plan!.ask).length).toBeGreaterThan(0);
    expect(sizeOf(plan!.ask)).toBeLessThanOrEqual(units(5));
  });

  it("treats an old price like a closed market, and an unknown price too", () => {
    const old = { priceAgeMs: DEFAULT_GLOBAL_SETTINGS.maxPriceAgeMs + 1 };
    const [stale] = planQuotes(MAKER, [marketInput(0, old)]);
    expect(stale!.bid).toEqual({ reason: "stale-price" });
    const [unknown] = planQuotes(MAKER, [marketInput(0, { markPrice: 0n, position: units(1) })]);
    expect(unknown!.bid).toEqual({ reason: "stale-price" });
  });

  it("quotes nothing at all, not even a reducing side, when stopped", () => {
    const [plan] = planQuotes(MAKER, [marketInput(0, { stopped: true, position: units(5) })]);
    expect(plan).toEqual({
      marketId: 0,
      bid: { reason: "stopped" },
      ask: { reason: "stopped" },
    });
  });

  it("reports a side under the minimum order instead of a dust quote", () => {
    const tiny = {
      ...DEFAULT_MARKET_SETTINGS,
      sizePerSide: usdc(0.5),
    };
    const [plan] = planQuotes(MAKER, [marketInput(0, { settings: tiny })]);
    expect(plan).toEqual({
      marketId: 0,
      bid: { reason: "under-minimum" },
      ask: { reason: "under-minimum" },
    });
  });

  it("drops levels rather than quote one under the minimum", () => {
    const small = { ...DEFAULT_MARKET_SETTINGS, sizePerSide: usdc(2.5) };
    const [plan] = planQuotes(MAKER, [marketInput(0, { settings: small })]);
    const bids = quotesOf(plan!.bid);
    expect(bids).toHaveLength(2);
    expect(bids.every((quote) => notionalAtMark(quote.size, quote.price) >= SCALE)).toBe(true);
  });

  it("does not quote a dust position that cannot be reduced above the minimum", () => {
    const [plan] = planQuotes(MAKER, [
      marketInput(0, { session: "closed", position: usdc(0.001) }),
    ]);
    expect(plan!.ask).toEqual({ reason: "under-minimum" });
  });
});

describe("rounding", () => {
  it("puts prices on the tick and sizes on the lot, with the bid under the mark and the ask over it", () => {
    const rough = marketInput(0, {
      markPrice: 123_456_789n,
      tickSize: 1_000n,
      lotSize: 7_000n,
      volatilityBps: 3,
    });
    const [plan] = planQuotes(MAKER, [rough]);
    for (const quote of [...quotesOf(plan!.bid), ...quotesOf(plan!.ask)]) {
      expect(quote.price % 1_000n).toBe(0n);
      expect(quote.size % 7_000n).toBe(0n);
    }
    expect(quotesOf(plan!.bid)[0]!.price).toBeLessThan(123_456_789n);
    expect(quotesOf(plan!.ask)[0]!.price).toBeGreaterThan(123_456_789n);
  });

  it("keeps the bid strictly under the ask even when the tick is wider than the spread", () => {
    const coarse = marketInput(0, { markPrice: usdc(100), tickSize: usdc(1) });
    const [plan] = planQuotes(MAKER, [coarse]);
    expect(quotesOf(plan!.bid)[0]!.price).toBeLessThan(usdc(100));
    expect(quotesOf(plan!.ask)[0]!.price).toBeGreaterThan(usdc(100));
  });
});
