import { describe, expect, it } from "vitest";
import { ladderOrders } from "../src/bots/house-maker.js";
import { NoiseTaker } from "../src/bots/noise-taker.js";
import { SeededRandom } from "../src/bots/rng.js";
import { ManualClock } from "../src/engine/clock.js";
import { mulDivScale } from "../src/engine/money.js";
import type { NewOrder } from "../src/engine/types.js";
import { NOTIONAL_TOO_SMALL } from "../src/engine/venue-orders.js";
import {
  MIN_ORDER_NOTIONAL,
  marketBySymbol,
  minOrderNotionalOf,
} from "../src/markets/catalogue.js";
import { DEFAULT_MARKET_SETTINGS, planQuotes } from "../src/markets/quote-plan.js";
import { dollars, makeVenue, openFunded, publish } from "./helpers.js";
import { MAKER, marketInput, quotesOf, usdc } from "./quote-plan-helpers.js";

const PERP = "NSOL-PERP";

describe("the in-memory venue holds every order to the market's minimum", () => {
  it("takes the minimum for a market the catalogue does not list", () => {
    expect(minOrderNotionalOf("NOPE-PERP")).toBe(MIN_ORDER_NOTIONAL);
    expect(minOrderNotionalOf(PERP)).toBe(MIN_ORDER_NOTIONAL);
  });

  it("refuses a limit order one step under the minimum and takes one exactly at it", async () => {
    const { venue, clock } = makeVenue();
    await openFunded(venue, "trader", { nUSD: 1_000 });
    await publish(venue, clock, PERP, 1_000);
    const order = (price: bigint): NewOrder => ({
      market: PERP,
      side: "buy",
      type: "limit",
      price,
      size: 1_000n,
    });

    expect(mulDivScale(1_000n, dollars(1_000))).toBe(MIN_ORDER_NOTIONAL);
    const under = await venue.placeOrder("trader", order(dollars(999.99)));
    expect(under.status).toBe("rejected");
    expect(under.reason).toContain(NOTIONAL_TOO_SMALL);

    const exact = await venue.placeOrder("trader", order(dollars(1_000)));
    expect(exact.status).toBe("open");
  });

  it("values a market order at the mark, whatever its worst price", async () => {
    const { venue, clock } = makeVenue();
    await openFunded(venue, "trader", { nUSD: 1_000 });
    const market = (price: bigint): NewOrder => ({
      market: PERP,
      side: "buy",
      type: "market",
      price,
      size: 1_000n,
    });

    await publish(venue, clock, PERP, 999.99);
    const under = await venue.placeOrder("trader", market(dollars(5_000)));
    expect(under.status).toBe("rejected");
    expect(under.reason).toContain(NOTIONAL_TOO_SMALL);

    await publish(venue, clock, PERP, 1_000);
    const exact = await venue.placeOrder("trader", market(dollars(0.01)));
    expect(exact.reason ?? "").not.toContain(NOTIONAL_TOO_SMALL);
  });

  describe("a reduce-only order", () => {
    const longOf = async (size: bigint) => {
      const { venue, clock } = makeVenue();
      await openFunded(venue, "long", { nUSD: 1_000 });
      await openFunded(venue, "maker", { nUSD: 1_000 });
      await publish(venue, clock, PERP, 100);
      await venue.placeOrder("maker", {
        market: PERP,
        side: "sell",
        type: "limit",
        price: dollars(100),
        size,
      });
      await venue.placeOrder("long", {
        market: PERP,
        side: "buy",
        type: "ioc",
        price: dollars(100),
        size,
      });
      await venue.placeOrder("maker", {
        market: PERP,
        side: "buy",
        type: "limit",
        price: dollars(100),
        size,
      });
      return venue;
    };
    const reduce = (size: bigint): NewOrder => ({
      market: PERP,
      side: "sell",
      type: "limit",
      price: dollars(100),
      size,
      reduceOnly: true,
    });

    it("closes a position below the minimum, whatever its size", async () => {
      const venue = await longOf(20_000n);
      await venue.placeOrder("long", {
        market: PERP,
        side: "sell",
        type: "limit",
        price: dollars(100),
        size: 15_000n,
        reduceOnly: true,
      });
      expect((await venue.traderState("long")).positions[PERP]!.size).toBe(5_000n);

      const close = await venue.placeOrder("long", reduce(5_000n));
      expect(close.status).not.toBe("rejected");
      expect((await venue.traderState("long")).positions[PERP]?.size ?? 0n).toBe(0n);
    });

    it("closes the whole position when asked for more than it holds", async () => {
      const venue = await longOf(5_000n);
      const close = await venue.placeOrder("long", reduce(50_000n));
      expect(close.reason ?? "").not.toContain(NOTIONAL_TOO_SMALL);
    });

    it("is held to the minimum when it leaves part of the position open", async () => {
      const venue = await longOf(20_000n);
      const part = await venue.placeOrder("long", reduce(5_000n));
      expect(part.status).toBe("rejected");
      expect(part.reason).toContain(NOTIONAL_TOO_SMALL);
      expect((await venue.traderState("long")).positions[PERP]!.size).toBe(20_000n);
    });
  });
});

describe("the house maker never plans a quote under the market's minimum", () => {
  const cases = [
    { symbol: "SOL", mark: 100 },
    { symbol: "NVDA", mark: 180 },
    { symbol: "XAU", mark: 4_000 },
  ];

  for (const { symbol, mark } of cases) {
    const listed = marketBySymbol(symbol)!;
    const min = minOrderNotionalOf(listed.trading.marketId);
    const planWith = (sizePerSide: bigint) => {
      const [plan] = planQuotes(MAKER, [
        marketInput(listed.id, {
          markPrice: usdc(mark),
          tickSize: listed.trading.tickSize,
          lotSize: listed.trading.lotSize,
          settings: {
            ...DEFAULT_MARKET_SETTINGS,
            levels: 1,
            sizePerSide,
            minOrderNotional: min,
          },
        }),
      ]);
      return plan!;
    };

    it(`drops a ${symbol} level under the minimum and keeps one over it`, () => {
      expect(planWith(min / 2n).bid).toEqual({ reason: "under-minimum" });
      expect(planWith(min / 2n).ask).toEqual({ reason: "under-minimum" });

      const shown = planWith(min * 3n);
      for (const quote of [...quotesOf(shown.bid), ...quotesOf(shown.ask)]) {
        expect(mulDivScale(quote.size, quote.price)).toBeGreaterThanOrEqual(min);
      }
      expect(quotesOf(shown.bid)).toHaveLength(1);
      expect(quotesOf(shown.ask)).toHaveLength(1);
    });
  }

  it("holds a market's own minimum, not a shared one", () => {
    const [plan] = planQuotes(MAKER, [
      marketInput(0, {
        settings: {
          ...DEFAULT_MARKET_SETTINGS,
          levels: 1,
          sizePerSide: usdc(3),
          minOrderNotional: usdc(5),
        },
      }),
    ]);
    expect(plan!.bid).toEqual({ reason: "under-minimum" });
  });

  it("leaves a single-market ladder level out when it falls under the minimum", () => {
    const shape = {
      market: PERP,
      levels: 2,
      spreadBps: 15,
      levelStepBps: 5,
      baseSizePerLevel: 9_000n,
      maxSkewBps: 20,
      lotSize: 1_000n,
    };
    const ladder = {
      mark: dollars(100),
      tickSize: 10_000n,
      position: 0n,
      positionLimit: 10n ** 12n,
    };
    expect(ladderOrders(shape, ladder)).toEqual([]);
    const askSideOnly = ladderOrders({ ...shape, baseSizePerLevel: 10_000n }, ladder);
    expect(askSideOnly.map((order) => order.side)).toEqual(["sell", "sell"]);
    const sized = ladderOrders({ ...shape, baseSizePerLevel: 11_000n }, ladder);
    expect(sized).toHaveLength(4);
    for (const order of sized) {
      expect(mulDivScale(order.size, order.price!)).toBeGreaterThanOrEqual(MIN_ORDER_NOTIONAL);
    }
  });
});

describe("the noise taker", () => {
  it("raises a size that would fall under the minimum to the least lot that meets it", async () => {
    const { venue, clock } = makeVenue();
    await publish(venue, clock, PERP, 100);
    const placed: NewOrder[] = [];
    const watching = Object.create(venue) as typeof venue;
    watching.placeOrder = async (trader, order) => {
      placed.push(order);
      return venue.placeOrder(trader, order);
    };
    const taker = new NoiseTaker({
      market: PERP,
      baseToken: "SOL",
      traderCount: 1,
      minSize: 1_000n,
      maxSize: 1_000n,
      lotSize: 1_000n,
      minIntervalMs: 1,
      maxIntervalMs: 1,
      worstPriceSlippageBps: 50,
      startingQuoteBalance: dollars(1_000),
      startingBaseBalance: 1n,
      clock: new ManualClock(0),
      random: new SeededRandom(7),
    });

    await taker.tick(watching);

    expect(placed).toHaveLength(1);
    expect(placed[0]!.size).toBe(10_000n);
  });
});
