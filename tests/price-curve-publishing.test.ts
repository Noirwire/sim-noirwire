import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningApp, startApp } from "../src/app.js";
import { makerTraderKey } from "../src/bots/bot-traders.js";
import { HouseMaker } from "../src/bots/house-maker.js";
import type { MakerSafety, Plan } from "../src/bots/maker-safety.js";
import { Activity } from "../src/activity/activity.js";
import { loadConfig } from "../src/config/config.js";
import { CandleAggregator } from "../src/data/candles.js";
import { FundLedger } from "../src/data/fund-ledger.js";
import { StatsTracker } from "../src/data/stats.js";
import { TapeStore } from "../src/data/tape-store.js";
import type { NewOrder, Venue } from "../src/engine/types.js";
import { placingOrdersThrough, rejectedOrder } from "../src/engine/venue-orders.js";
import { Hub } from "../src/http/hub.js";
import type { AppContext } from "../src/http/context.js";
import { buildServer } from "../src/http/server.js";
import { CurveBook } from "../src/markets/curve-book.js";
import { CURVE_MAX_AGE_MS, type PriceCurve } from "../src/markets/price-curve.js";
import type { PriceSource } from "../src/prices/price-source.js";
import { dollars, makeVenue, openFunded, publish } from "./helpers.js";

const PERP = "NSOL-PERP";
const REQUOTE_MS = 1_000;

interface Steering {
  plan: Plan | null;
  noMark: boolean;
  /** Orders the venue refuses, which therefore never rest. */
  refuse: (order: NewOrder) => boolean;
}

/** A maker reporting to a curve book, on the in-memory venue, with its plan and its venue steerable. */
const reportingMaker = async () => {
  const { venue: memory, clock } = makeVenue();
  await publish(memory, clock, PERP, 100);
  await openFunded(memory, "taker", { nUSD: 100_000 });
  const steering: Steering = { plan: null, noMark: false, refuse: () => false };
  const safety = {
    assess: async (): Promise<Plan> =>
      steering.plan ?? {
        action: "quote",
        centre: (await memory.markets()).find((market) => market.id === PERP)!.markPrice!,
        extraSpreadBps: 0,
        reduceOnly: false,
      },
    alert: () => {},
    requoteSucceeded: () => {},
    ladderResting: () => {},
    mayGrow: () => true,
    stopFor: async () => {},
  } as unknown as MakerSafety;
  const refusing = placingOrdersThrough(memory, (trader: string, order: NewOrder) =>
    trader === makerTraderKey(PERP) && steering.refuse(order)
      ? Promise.resolve(rejectedOrder("refused", 0n, order, "post-only order would match"))
      : memory.placeOrder(trader, order),
  );
  const venue = new Proxy(refusing, {
    get(target, property) {
      if (property === "markets") {
        return async () => {
          const markets = await target.markets();
          return steering.noMark
            ? markets.map((market) => ({ ...market, markPrice: null }))
            : markets;
        };
      }
      const value = Reflect.get(target, property) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Venue;
  const published: PriceCurve[] = [];
  const book = new CurveBook(clock, (curve) => published.push(curve));
  const maker = new HouseMaker({
    market: PERP,
    kind: "perp",
    baseToken: "SOL",
    quoteToken: "nUSD",
    levels: 2,
    spreadBps: 10,
    levelStepBps: 5,
    baseSizePerLevel: dollars(1),
    requoteThresholdBps: 5,
    requoteIntervalMs: REQUOTE_MS,
    positionLimitNotional: dollars(1_000),
    maxSkewBps: 20,
    lotSize: 1_000n,
    startingQuoteBalance: dollars(100_000),
    startingBaseBalance: 0n,
    clock,
    safety,
    onCurveState: (state) => book.report(PERP, state),
  });
  await maker.ensureOpen(venue);
  const tick = async (advanceMs = 0): Promise<void> => {
    clock.advance(advanceMs);
    await maker.tick(venue);
  };
  return { memory, clock, steering, published, book, maker, tick };
};

describe("the curve of the house maker's resting orders", () => {
  it("shows what the venue acknowledged as resting and leaves out an order it refused", async () => {
    const { steering, book, tick } = await reportingMaker();
    // The second level of the bids is never acknowledged.
    steering.refuse = (order) => order.side === "buy" && order.price! < dollars(99.83);
    await tick();

    const { curve } = book.current(PERP)!;
    expect(curve.reason).toBeNull();
    expect(curve.referencePrice).toBe(dollars(100));
    expect(curve.bids).toEqual([{ price: dollars(99.85), size: dollars(1) }]);
    expect(curve.asks).toEqual([
      { price: dollars(100.15), size: dollars(1) },
      { price: dollars(100.2), size: dollars(1) },
    ]);
  });

  it("drops a cancelled order from the next curve and raises the sequence only when something changed", async () => {
    const { memory, clock, published, book, tick } = await reportingMaker();
    await tick();
    expect(published.map((curve) => curve.sequence)).toEqual([1]);
    const firstBids = published[0].bids.map((level) => level.price);

    // Nothing changed: the curve is confirmed again and nothing is published.
    await tick(100);
    expect(published).toHaveLength(1);

    // The price moves, so the old orders are cancelled and a new ladder rests.
    await publish(memory, clock, PERP, 101);
    await tick(REQUOTE_MS);
    expect(published.map((curve) => curve.sequence)).toEqual([1, 2]);
    const latest = book.current(PERP)!.curve;
    for (const price of firstBids) {
      expect(latest.bids.map((level) => level.price)).not.toContain(price);
    }
    expect(latest.referencePrice).toBe(dollars(101));
  });

  it("clips each side to the room the maker has left under its position limit", async () => {
    const { memory, steering, book, tick, maker } = await reportingMaker();
    await tick();
    // A taker lifts the asks until the maker is short; the limit then leaves less room to sell.
    await memory.placeOrder("taker", {
      market: PERP,
      side: "buy",
      type: "ioc",
      price: dollars(110),
      size: dollars(2),
    });
    expect((await memory.traderState(maker.trader)).positions[PERP]?.size).toBe(-dollars(2));
    steering.plan = null;
    await tick(REQUOTE_MS);
    const { curve } = book.current(PERP)!;
    // A position limit of 1000 at 100 is 10 units: 8 are left to sell, and the two levels show 2.
    expect(curve.asks.reduce((sum, level) => sum + level.size, 0n)).toBeLessThanOrEqual(dollars(8));
    expect(curve.bids.length).toBeGreaterThan(0);
  });

  it.each([
    ["stood-down", { action: "stop" } as Plan, false],
    ["paused", { action: "pull", reason: "a source is old" } as Plan, false],
    ["no-reference-price", null, true],
  ] as const)("shows an empty curve with the reason %s", async (reason, plan, noMark) => {
    const { steering, published, book, tick } = await reportingMaker();
    await tick();
    expect(book.current(PERP)!.curve.bids.length).toBeGreaterThan(0);

    steering.plan = plan;
    steering.noMark = noMark;
    await tick(100);

    const { curve } = book.current(PERP)!;
    expect(curve.reason).toBe(reason);
    expect(curve.bids).toEqual([]);
    expect(curve.asks).toEqual([]);
    expect(published.at(-1)).toBe(curve);
  });

  it("marks a curve stale once the maker has not confirmed it within the maximum age", async () => {
    const { clock, book, tick } = await reportingMaker();
    await tick();
    expect(book.current(PERP)!.stale).toBe(false);
    clock.advance(CURVE_MAX_AGE_MS + 1);
    expect(book.current(PERP)!.stale).toBe(true);
    await tick();
    expect(book.current(PERP)!.stale).toBe(false);
  });
});

describe("the curve route and message", () => {
  const buildCtx = (on: boolean) => {
    const config = loadConfig({
      ALLOWED_ORIGINS: "http://localhost:9999",
      ...(on ? { PUBLISH_PRICE_CURVE: "on" } : {}),
    } as NodeJS.ProcessEnv);
    const { venue, clock } = makeVenue();
    const hub = new Hub();
    const messages: unknown[] = [];
    hub.subscribe(PERP, (payload) => messages.push(JSON.parse(payload)));
    const curves = on ? new CurveBook(clock, (curve) => hub.broadcastCurve(curve)) : undefined;
    const ctx: AppContext = {
      config,
      venue,
      tape: new TapeStore(),
      candles: new CandleAggregator(),
      stats: new StatsTracker(),
      fundLedger: new FundLedger({ perIpLimit: 1, perIpWindowMs: 1_000, clock }),
      hub,
      curves,
      activity: new Activity({
        lifecycle: { wake: async () => {}, sleep: async () => {} },
        idleAfterMs: 60_000,
        idleAfterLastSocketMs: 15_000,
        onError: () => {},
      }),
    };
    return { ctx, curves, messages, clock };
  };

  it("is off by default: no route and no message", async () => {
    expect(loadConfig({} as NodeJS.ProcessEnv).PUBLISH_PRICE_CURVE).toBe(false);
    const { ctx, messages } = buildCtx(false);
    const app = await buildServer(ctx);
    expect((await app.inject({ method: "GET", url: `/v1/curve?market=${PERP}` })).statusCode).toBe(
      404,
    );
    expect(messages).toEqual([]);
    await app.close();
  });

  it("serves the latest curve, sends it on the stream and marks it stale when it is old", async () => {
    const { ctx, curves, messages, clock } = buildCtx(true);
    const app = await buildServer(ctx);
    const url = `/v1/curve?market=${PERP}`;

    expect((await app.inject({ method: "GET", url })).statusCode).toBe(503);

    curves!.report(PERP, {
      reason: null,
      referencePrice: dollars(100),
      resting: [
        { side: "buy", price: dollars(99.9), size: dollars(2) },
        { side: "sell", price: dollars(100.1), size: dollars(3) },
      ],
      headroom: { buy: dollars(1.5), sell: dollars(10) },
    });
    expect(messages).toEqual([
      {
        type: "curve",
        market: PERP,
        sequence: 1,
        referencePrice: "100.000000",
        asOfMs: clock.nowMs(),
        reason: null,
        bids: [{ price: "99.900000", size: "1.500000" }],
        asks: [{ price: "100.100000", size: "3.000000" }],
      },
    ]);

    const live = await app.inject({ method: "GET", url });
    expect(live.statusCode).toBe(200);
    expect(JSON.parse(live.body)).toMatchObject({
      sequence: 1,
      stale: false,
      maxAgeMs: CURVE_MAX_AGE_MS,
      bids: [{ price: "99.900000", size: "1.500000" }],
    });

    clock.advance(CURVE_MAX_AGE_MS + 1);
    expect(JSON.parse((await app.inject({ method: "GET", url })).body).stale).toBe(true);

    expect(
      (await app.inject({ method: "GET", url: "/v1/curve?market=NOPE-PERP" })).statusCode,
    ).toBe(400);
    expect((await app.inject({ method: "GET", url: "/v1/curve" })).statusCode).toBe(400);
    await app.close();
  });
});

describe("the curve in the running service", () => {
  const DATA_DIR = join("data-test", `curve-${Date.now()}`);
  const quietPrices: PriceSource = {
    start: () => {},
    stop: () => {},
    setPace: () => {},
    pollNow: async () => true,
  };
  let running: RunningApp | null = null;

  afterEach(async () => {
    await running?.close();
    running = null;
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  const start = async (env: Record<string, string>) => {
    const config = loadConfig({
      VENUE: "memory",
      HOST: "127.0.0.1",
      DATA_DIR,
      NOISE_TAKERS_ENABLED: "0",
      LIQUIDATOR_ENABLED: "0",
      HOUSE_MAKER_TICK_MS: "50",
      ...env,
    } as NodeJS.ProcessEnv);
    running = await startApp({ ...config, PORT: 0 }, { priceSource: quietPrices });
    await running.botsStarted;
    return (path: string) => fetch(`http://127.0.0.1:${running?.port}${path}`);
  };

  it("has no curve route while the switch is off", async () => {
    const get = await start({});
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await get(`/v1/curve?market=${PERP}`)).status).toBe(404);
  });

  it("publishes an empty curve with its reason while the market has no price", async () => {
    const get = await start({ PUBLISH_PRICE_CURVE: "on" });
    await new Promise((resolve) => setTimeout(resolve, 500));
    const response = await get(`/v1/curve?market=${PERP}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      market: PERP,
      reason: "no-reference-price",
      bids: [],
      asks: [],
      stale: false,
    });
  });
});
