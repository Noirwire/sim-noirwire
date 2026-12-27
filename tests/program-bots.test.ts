import { describe, expect, it, vi } from "vitest";
import { houseSeatTraderKey } from "../src/bots/bot-traders.js";
import { loadConfig } from "../src/config/config.js";
import { MARKETS } from "../src/engine/markets.js";
import type {
  ChainMarketReading,
  ChainPlacement,
  ChainReading,
  ProgramChain,
} from "../src/markets/program-chain.js";
import { openBots } from "../src/wiring/bots.js";
import type { VenueWiring } from "../src/wiring/venue-wiring.js";

const quiet = { onError: () => {}, onRecovered: () => {} };

const env = {
  VENUE: "rollup",
  NOISE_TAKERS_ENABLED: "0",
  LIQUIDATOR_ENABLED: "0",
  HOUSE_MAKER_PROGRAM_LAYOUT: "1",
  HOUSE_MAKER_TICK_MS: "1000",
};

class StubChain implements ProgramChain {
  cancelledAll: number[] = [];
  constructor(private readonly failing: number[] = []) {}
  async read(): Promise<ChainReading> {
    const market: ChainMarketReading = {
      marketId: 0,
      baseLot: 1_000n,
      baseDecimals: 9,
      tick: 10n,
      minSize: 100n,
      minNotional: 5_000_000n,
      maxOpenOrders: 32,
      imBps: 2_000,
      mmBps: 1_000,
      maxPriceAgeSeconds: 30,
      mark: 150n,
      publishTimeSeconds: Math.floor(Date.now() / 1_000),
      oracleHealthy: true,
      status: "active",
      session: "open",
      sessionChangedAtSeconds: 0,
      fundingIndex: 0n,
    };
    return {
      nowSeconds: Math.floor(Date.now() / 1_000),
      exchangePaused: false,
      quoteGuardOk: true,
      showCap: 200_000_000n,
      markets: [market],
      collateral: 600_000_000n,
      positions: [],
      orders: [],
    };
  }
  async placeShared(): Promise<ChainPlacement> {
    return { kind: "rested", orderSeq: 1n };
  }
  async cancel(): Promise<void> {}
  async cancelAll(marketId: number): Promise<void> {
    if (this.failing.includes(marketId)) throw new Error("the rollup did not answer");
    this.cancelledAll.push(marketId);
  }
}

const wiringWith = (chain: StubChain, missing: string[] = []) => {
  const venue = { openTrader: vi.fn(async () => {}), deposit: vi.fn(async () => {}) };
  const wiring = {
    venue,
    botVenue: venue,
    botMarkets: [MARKETS[0]],
    afterMakersOpen: vi.fn(async () => {}),
    houseProgram: async () => ({ chain, problems: async () => missing }),
    needsFundingUpdater: false,
    liquidationTargets: () => [],
  } as unknown as VenueWiring;
  return { wiring, venue };
};

describe("the house maker on the program layout", () => {
  it("opens the house seat, funds it with the budget and starts one loop", async () => {
    const { wiring, venue } = wiringWith(new StubChain());
    const bots = await openBots(loadConfig(env), wiring, quiet);
    expect(venue.openTrader).toHaveBeenCalledWith(houseSeatTraderKey);
    expect(venue.deposit).toHaveBeenCalledWith(houseSeatTraderKey, "nUSD", 600_000_000n);
    const loops = bots.start();
    expect(loops).toHaveLength(1);
    for (const loop of loops) loop.stop();
  });

  it("refuses to start, saying which admin step is missing", async () => {
    const { wiring } = wiringWith(new StubChain(), [
      "The shared_budget gate (bit 7) is closed: the admin has to open it.",
    ]);
    await expect(openBots(loadConfig(env), wiring, quiet)).rejects.toThrow(
      "HOUSE_MAKER_PROGRAM_LAYOUT=1 cannot start: The shared_budget gate (bit 7) is closed",
    );
  });

  it("refuses to run beside the per-market bots", async () => {
    const { wiring } = wiringWith(new StubChain());
    await expect(
      openBots(loadConfig({ ...env, NOISE_TAKERS_ENABLED: "1" }), wiring, quiet),
    ).rejects.toThrow("NOISE_TAKERS_ENABLED");
  });

  it("is not ready to trade before its first round, and ready after a good one", async () => {
    vi.useFakeTimers();
    try {
      const { wiring } = wiringWith(new StubChain());
      const bots = await openBots(loadConfig(env), wiring, quiet);
      const loops = bots.start();
      expect(bots.trading().ready).toBe(false);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(bots.trading()).toEqual({ ready: true });
      for (const loop of loops) loop.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes every market's orders off at shutdown and says which it could not", async () => {
    const chain = new StubChain([3]);
    const { wiring } = wiringWith(chain);
    const lines: string[] = [];
    const bots = await openBots(loadConfig(env), wiring, {
      onError: (what) => lines.push(what),
      onRecovered: () => {},
    });
    await bots.withdrawQuotes();
    expect(chain.cancelledAll).toHaveLength(10);
    expect(chain.cancelledAll).not.toContain(3);
    expect(lines.join(" ")).toContain("markets 3");
  });

  it("changes nothing with the switch off", async () => {
    const { wiring, venue } = wiringWith(new StubChain());
    await openBots(loadConfig({ ...env, HOUSE_MAKER_PROGRAM_LAYOUT: "0" }), wiring, quiet).catch(
      () => {},
    );
    expect(venue.deposit).not.toHaveBeenCalledWith(houseSeatTraderKey, "nUSD", expect.anything());
  });
});

describe("the program layout with the per-market risk flag set", () => {
  it("starts: that flag belongs to the maker that is not running", async () => {
    const { wiring } = wiringWith(new StubChain());
    const bots = await openBots(
      loadConfig({ ...env, HOUSE_MAKER_RISK_RULES: "1", MAGICBLOCK_REFERENCE: "on" }),
      wiring,
      quiet,
    );
    expect(bots.start()).toHaveLength(1);
  });

  it("starts with the flag off and the MagicBlock reference on", async () => {
    const { wiring } = wiringWith(new StubChain());
    await expect(
      openBots(loadConfig({ ...env, MAGICBLOCK_REFERENCE: "on" }), wiring, quiet),
    ).resolves.toBeDefined();
  });
});
