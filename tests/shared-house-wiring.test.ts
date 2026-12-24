import { describe, expect, it, vi } from "vitest";
import { houseSeatTraderKey, makerTraderKey } from "../src/bots/bot-traders.js";
import { loadConfig } from "../src/config/config.js";
import { systemClock } from "../src/engine/clock.js";
import { MARKETS } from "../src/engine/markets.js";
import { MemoryVenue } from "../src/engine/memory-venue.js";
import { openBots } from "../src/wiring/bots.js";
import type { VenueWiring } from "../src/wiring/venue-wiring.js";
import { dollars, makerWiring } from "./helpers.js";

const SOL = "NSOL-PERP";
const NVDA = "NNVDA-PERP";
const OPEN_MARKETS_MS = Date.parse("2026-12-16T15:00:00Z");
const quiet = { onError: () => {}, onRecovered: () => {} };

const configWith = (env: Record<string, string>) => ({
  ...loadConfig({
    VENUE: "memory",
    NOISE_TAKERS_ENABLED: "0",
    LIQUIDATOR_ENABLED: "0",
    HOUSE_MAKER_REQUOTE_INTERVAL_MS: "10000",
    HOUSE_MAKER_TICK_MS: "1000",
    HOUSE_MAKER_POSITION_LIMIT_NUSD: "250",
    ...env,
  }),
  NETWORK: "devnet",
});

const twoPerps = (venue: MemoryVenue): VenueWiring => ({
  ...makerWiring(venue, MARKETS[0]),
  botMarkets: [MARKETS[0], MARKETS[1]],
});

const equityOf = async (venue: MemoryVenue, trader: string): Promise<bigint> =>
  (await venue.traderState(trader)).equity;

const runSeconds = async (venue: MemoryVenue, start: () => { stop(): void }[], seconds: number) => {
  vi.useFakeTimers();
  vi.setSystemTime(OPEN_MARKETS_MS);
  vi.stubGlobal("fetch", () => Promise.reject(new Error("no network in this test")));
  try {
    const loops = start();
    for (let second = 0; second < seconds; second += 1) {
      for (const market of [SOL, NVDA]) {
        await venue.publishPrice(market, dollars(100), systemClock.nowMs());
      }
      await vi.advanceTimersByTimeAsync(1_000);
    }
    for (const loop of loops) loop.stop();
    return loops.length;
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
};

describe("the makers with the shared budget switched off", () => {
  it("is off unless it is asked for", () => {
    expect(loadConfig({ VENUE: "memory" }).HOUSE_MAKER_SHARED_BUDGET).toBe(false);
  });

  it("builds every maker as it always was: its own seat, funded for itself, and a loop of its own", async () => {
    const venue = new MemoryVenue({ clock: systemClock });
    const bots = await openBots(configWith({}), twoPerps(venue), quiet);

    expect(await equityOf(venue, makerTraderKey(SOL))).toBe(dollars(1_000));
    expect(await equityOf(venue, makerTraderKey(NVDA))).toBe(dollars(1_000));
    expect(await equityOf(venue, houseSeatTraderKey)).toBe(0n);

    const loops = await runSeconds(venue, () => bots.start(), 12);
    expect(loops).toBe(3);
    for (const market of [SOL, NVDA]) {
      const own = await venue.traderState(makerTraderKey(market));
      expect(own.openOrders.length, market).toBeGreaterThan(0);
      expect(own.openOrders.every((order) => order.market === market)).toBe(true);
    }
    expect((await venue.traderState(houseSeatTraderKey)).openOrders).toHaveLength(0);
  });
});

describe("the makers with the shared budget switched on", () => {
  it("funds one seat once, and has the perpetual makers quote from it under one loop", async () => {
    const venue = new MemoryVenue({ clock: systemClock, seatMarketSlots: 2 });
    const bots = await openBots(
      configWith({ HOUSE_MAKER_SHARED_BUDGET: "1" }),
      twoPerps(venue),
      quiet,
    );

    expect(await equityOf(venue, houseSeatTraderKey)).toBe(dollars(1_000));
    expect(await equityOf(venue, makerTraderKey(SOL))).toBe(0n);
    expect(await equityOf(venue, makerTraderKey(NVDA))).toBe(0n);

    const loops = await runSeconds(venue, () => bots.start(), 12);
    expect(loops).toBe(2);
    const seat = await venue.traderState(houseSeatTraderKey);
    const markets = new Set(seat.openOrders.map((order) => order.market));
    expect(markets).toEqual(new Set([SOL, NVDA]));
    expect(seat.openOrders.length).toBeLessThanOrEqual(56);
    expect((await venue.traderState(makerTraderKey(SOL))).openOrders).toHaveLength(0);
  });

  it("takes every maker's quotes off the venue when they are withdrawn", async () => {
    const venue = new MemoryVenue({ clock: systemClock, seatMarketSlots: 2 });
    const bots = await openBots(
      configWith({ HOUSE_MAKER_SHARED_BUDGET: "1" }),
      twoPerps(venue),
      quiet,
    );
    await runSeconds(venue, () => bots.start(), 6);
    expect((await venue.traderState(houseSeatTraderKey)).openOrders.length).toBeGreaterThan(0);
    await bots.withdrawQuotes();
    expect((await venue.traderState(houseSeatTraderKey)).openOrders).toHaveLength(0);
  });

  it("refuses to start on the rollup venue, which has no shared seat for the makers", async () => {
    const venue = new MemoryVenue({ clock: systemClock });
    const config = { ...configWith({ HOUSE_MAKER_SHARED_BUDGET: "1" }), VENUE: "rollup" as const };
    await expect(openBots(config, twoPerps(venue), quiet)).rejects.toThrow(
      "HOUSE_MAKER_SHARED_BUDGET",
    );
  });
});
