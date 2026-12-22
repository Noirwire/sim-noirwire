import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { PublicKey } from "@solana/web3.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makerTraderKey } from "../src/bots/bot-traders.js";
import { HouseMaker } from "../src/bots/house-maker.js";
import { MakerControl, controlPath } from "../src/bots/maker-control.js";
import { MakerRisk } from "../src/bots/maker-risk.js";
import { MakerSafety } from "../src/bots/maker-safety.js";
import { MakerLedger, makerStatePath } from "../src/bots/maker-state.js";
import { ManualClock } from "../src/engine/clock.js";
import { MemoryVenue } from "../src/engine/memory-venue.js";
import type { MarketConfig } from "../src/engine/markets.js";
import { marketByPerpetualId } from "../src/markets/catalogue.js";
import type { CurveState } from "../src/markets/curve-book.js";
import { enabledMarkets } from "../src/markets/enabled-markets.js";
import { closedWhen } from "../src/markets/sessions.js";
import {
  MAGICBLOCK_ORACLE_ID,
  type PriceAccount,
  type PriceAccountLink,
  marketFeed,
  readMagicblockAccount,
} from "../src/prices/magicblock-price.js";
import type { Reference } from "../src/prices/reference-price.js";
import { wireMarketReferences } from "../src/wiring/market-references.js";
import { dollars } from "./helpers.js";

const ROOT = join("data-test", `market-feeds-${Date.now()}`);
afterAll(() => rm(ROOT, { recursive: true, force: true }));

const DISCRIMINATOR = [234, 161, 14, 36, 172, 239, 15, 232];

/** A price account as the oracle publishes it: `raw` at `decimals` stored decimals, dated `seconds`. */
const accountOf = (
  address: PublicKey,
  raw: bigint,
  decimals: number,
  seconds: number,
): PriceAccount => {
  const data = new Uint8Array(144);
  data.set(DISCRIMINATOR, 0);
  data[40] = 1;
  data.set(address.toBuffer(), 41);
  const view = new DataView(data.buffer);
  view.setBigInt64(73, raw, true);
  view.setInt32(89, decimals, true);
  view.setBigInt64(93, BigInt(seconds), true);
  return { data, owner: MAGICBLOCK_ORACLE_ID };
};

const catalogued = (id: string) => {
  const listed = marketByPerpetualId(id);
  if (!listed) throw new Error(`no market ${id}`);
  return listed;
};

describe("a price account read for a catalogue market", () => {
  const TSLA = catalogued("NTSLA-PERP");
  const GOLD = catalogued("NXAU-PERP");

  it("reads a 5 decimal feed and a 3 decimal feed at their own decimals", () => {
    const tsla = marketFeed(TSLA);
    const gold = marketFeed(GOLD);
    expect(
      readMagicblockAccount(
        accountOf(tsla.address, 41_250_000n, 5, 100),
        tsla.address,
        tsla.expectation,
      ).price,
    ).toBe(dollars(412.5));
    expect(
      readMagicblockAccount(
        accountOf(gold.address, 4_350_123n, 3, 100),
        gold.address,
        gold.expectation,
      ).price,
    ).toBe(dollars(4350.123));
  });

  it("refuses an account that stores other decimals than the catalogue records for the market", () => {
    const { address, expectation } = marketFeed(TSLA);
    expect(() =>
      readMagicblockAccount(accountOf(address, 4_125_000_000n, 8, 100), address, expectation),
    ).toThrow("stores 8 decimals, not the 5 the TSLA/USD feed has");
  });

  it("refuses another market's account, naming the market it expected", () => {
    const tsla = marketFeed(TSLA);
    const gold = marketFeed(GOLD);
    expect(() =>
      readMagicblockAccount(
        accountOf(gold.address, 4_350_123n, 3, 100),
        tsla.address,
        tsla.expectation,
      ),
    ).toThrow("not the TSLA/USD feed");
  });
});

class Link implements PriceAccountLink {
  listener: ((account: PriceAccount) => void) | null = null;
  read = async (): Promise<PriceAccount | null> => null;
  onChange(listener: (account: PriceAccount) => void): void {
    this.listener = listener;
  }
  close(): void {}
}

const FRIDAY_EVENING = Date.parse("2026-12-19T00:58:00Z");
const WEDNESDAY_MIDDAY = Date.parse("2026-12-23T17:00:00Z");

const maker = (config: MarketConfig, lotsPerLevel: bigint) => ({
  market: config.id,
  kind: config.kind,
  baseToken: config.base,
  quoteToken: config.quote,
  levels: 2,
  spreadBps: 15,
  levelStepBps: 5,
  baseSizePerLevel: config.lotSize * lotsPerLevel,
  requoteThresholdBps: 6,
  requoteIntervalMs: 10_000,
  positionLimitNotional: dollars(5_000),
  maxSkewBps: 20,
  lotSize: config.lotSize,
  startingQuoteBalance: dollars(100_000),
  startingBaseBalance: 0n,
});

/**
 * One maker for each symbol on the memory venue, each quoting from its own catalogue feed, wired
 * the way the service does it. A feed is moved with `publish`; time moves with `tick`.
 */
const rig = async (name: string, symbols: string[], startMs: number) => {
  const dir = join(ROOT, name);
  await mkdir(dir, { recursive: true });
  const clock = new ManualClock(startMs);
  const configs = symbols.flatMap((symbol) =>
    enabledMarkets({ ENABLED_MARKETS: symbol }).filter((market) => market.kind === "perp"),
  );
  const venue = new MemoryVenue({ clock, markets: configs });
  const links = new Map<string, Link>();
  const wired = wireMarketReferences(
    configs,
    { read: async (): Promise<Reference> => ({ ok: false, reason: "no SOL here" }) },
    {
      link: (address) => {
        const link = new Link();
        links.set(address.toBase58(), link);
        return link;
      },
      maxAgeMs: 3_000,
      clock,
    },
  );
  const loops = wired.feeds.map((feed) => feed.follow());
  const said = { alerts: [] as string[], notices: [] as string[] };
  const voice = {
    alert: (message: string) => said.alerts.push(message),
    notice: (message: string) => said.notices.push(message),
  };
  const curves = new Map<string, CurveState>();
  const makers = new Map<string, HouseMaker>();
  for (const config of configs) {
    const ledger = await MakerLedger.open(makerStatePath(dir, config.id));
    const listed = catalogued(config.id);
    const safety = new MakerSafety({
      reference: wired.references,
      risk: new MakerRisk(ledger, clock, config.id, voice),
      control: new MakerControl(controlPath(dir)),
      clock,
      voice,
      market: config.id,
      marketClosed: closedWhen(listed),
    });
    const quoter = new HouseMaker({
      ...maker(config, 10_000n),
      clock,
      safety,
      ledger,
      onCurveState: (state) => curves.set(config.id, state),
    });
    await quoter.ensureOpen(venue);
    makers.set(config.id, quoter);
  }
  const prices = new Map<string, { raw: bigint; decimals: number }>();
  const feeding = new Set<string>(configs.map((config) => config.id));
  /** The feed of `id` now shows `dollarsPrice`, which the venue's mark follows. */
  const publish = async (id: string, dollarsPrice: number): Promise<void> => {
    const { expectation } = marketFeed(catalogued(id));
    const decimals = expectation.decimals ?? 8;
    prices.set(id, { raw: BigInt(Math.round(dollarsPrice * 10 ** decimals)), decimals });
    await venue.publishPrice(id, dollars(dollarsPrice), clock.nowMs());
  };
  const push = (id: string): void => {
    const price = prices.get(id);
    if (!price) return;
    const { address } = marketFeed(catalogued(id));
    links
      .get(address.toBase58())
      ?.listener?.(
        accountOf(address, price.raw, price.decimals, Math.floor(clock.nowMs() / 1_000)),
      );
  };
  const tick = async (seconds = 1): Promise<void> => {
    clock.advance(seconds * 1_000);
    for (const [id, price] of prices) {
      await venue.publishPrice(
        id,
        dollars(Number(price.raw) / 10 ** price.decimals),
        clock.nowMs(),
      );
      if (feeding.has(id)) push(id);
    }
    for (const quoter of makers.values()) await quoter.tick(venue).catch(() => {});
  };
  const resting = async (id: string) => (await venue.traderState(makerTraderKey(id))).openOrders;
  return {
    clock,
    configs,
    curves,
    said,
    publish,
    tick,
    resting,
    feeding,
    stop: () => loops.forEach((loop) => loop.stop()),
  };
};

/** Ten quiet seconds of prices, which is how long the maker watches before it quotes, and a few more. */
const warmUp = async (world: Awaited<ReturnType<typeof rig>>): Promise<void> => {
  for (let second = 0; second < 14; second += 1) await world.tick();
};

describe("makers on feeds of different decimals", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("quotes a 5 decimal market and a 3 decimal market each around its own price", async () => {
    const world = await rig("two-feeds", ["TSLA", "XAU"], WEDNESDAY_MIDDAY);
    await world.publish("NTSLA-PERP", 412.5);
    await world.publish("NXAU-PERP", 4350.123);
    await warmUp(world);

    const around = async (id: string, price: number) => {
      const orders = await world.resting(id);
      const bids = orders.filter((order) => order.side === "buy").map((order) => order.price);
      const asks = orders.filter((order) => order.side === "sell").map((order) => order.price);
      expect(bids.length).toBeGreaterThan(0);
      expect(asks.length).toBeGreaterThan(0);
      const centre = Number(dollars(price));
      for (const bid of bids) expect(Number(bid)).toBeLessThan(centre);
      for (const ask of asks) expect(Number(ask)).toBeGreaterThan(centre);
      for (const level of [...bids, ...asks]) {
        expect(Math.abs(Number(level) - centre) / centre).toBeLessThan(0.01);
      }
    };
    await around("NTSLA-PERP", 412.5);
    await around("NXAU-PERP", 4350.123);
    expect(world.curves.get("NTSLA-PERP")?.reason).toBeNull();
    expect(world.curves.get("NXAU-PERP")?.referencePrice).toBeGreaterThan(
      world.curves.get("NTSLA-PERP")?.referencePrice ?? 0n,
    );
    world.stop();
  });

  it("stands a market down when its own feed fails, while the others keep quoting", async () => {
    const world = await rig("failing-feed", ["TSLA", "XAU"], WEDNESDAY_MIDDAY);
    await world.publish("NTSLA-PERP", 412.5);
    await world.publish("NXAU-PERP", 4350.123);
    await warmUp(world);
    expect((await world.resting("NTSLA-PERP")).length).toBeGreaterThan(0);
    expect((await world.resting("NXAU-PERP")).length).toBeGreaterThan(0);

    world.feeding.delete("NXAU-PERP");
    for (let second = 0; second < 6; second += 1) await world.tick();

    expect(await world.resting("NXAU-PERP")).toEqual([]);
    expect(world.curves.get("NXAU-PERP")?.reason).toBe("paused");
    expect(world.said.notices.some((line) => line.includes("NXAU-PERP maker pulled"))).toBe(true);
    expect((await world.resting("NTSLA-PERP")).length).toBeGreaterThan(0);
    expect(world.curves.get("NTSLA-PERP")?.reason).toBeNull();
    world.stop();
  });
});

describe("a market that shuts", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("quotes in its session, pulls at the close, stays out all weekend and resumes after the open", async () => {
    const world = await rig("session", ["TSLA"], FRIDAY_EVENING);
    await world.publish("NTSLA-PERP", 412.5);
    await warmUp(world);
    expect((await world.resting("NTSLA-PERP")).length).toBeGreaterThan(0);
    expect(world.curves.get("NTSLA-PERP")?.reason).toBeNull();

    const runTo = async (utc: string): Promise<void> => {
      while (world.clock.nowMs() < Date.parse(utc)) await world.tick();
    };

    // Friday 20:00 in New York is 01:00 UTC on Saturday.
    await runTo("2026-12-19T00:59:58Z");
    expect((await world.resting("NTSLA-PERP")).length).toBeGreaterThan(0);
    await runTo("2026-12-19T01:00:01Z");
    expect(await world.resting("NTSLA-PERP")).toEqual([]);
    expect(world.curves.get("NTSLA-PERP")?.reason).toBe("market-closed");
    expect(world.curves.get("NTSLA-PERP")?.resting).toEqual([]);

    world.clock.set(Date.parse("2026-12-20T15:00:00Z"));
    await world.tick();
    expect(await world.resting("NTSLA-PERP")).toEqual([]);
    expect(world.curves.get("NTSLA-PERP")?.reason).toBe("market-closed");

    // Sunday 20:00 in New York is 01:00 UTC on Monday; the five minutes after it count as shut.
    world.clock.set(Date.parse("2026-12-21T00:59:00Z"));
    await runTo("2026-12-21T01:00:30Z");
    expect(world.curves.get("NTSLA-PERP")?.reason).toBe("market-closed");
    await runTo("2026-12-21T01:04:58Z");
    expect(world.curves.get("NTSLA-PERP")?.reason).toBe("market-closed");
    expect(await world.resting("NTSLA-PERP")).toEqual([]);

    await runTo("2026-12-21T01:05:20Z");
    expect((await world.resting("NTSLA-PERP")).length).toBeGreaterThan(0);
    expect(world.curves.get("NTSLA-PERP")?.reason).toBeNull();
    world.stop();
  });

  it("leaves a market that never closes alone", () => {
    expect(closedWhen(catalogued("NSOL-PERP"))).toBeUndefined();
    expect(closedWhen(catalogued("NBTC-PERP"))).toBeUndefined();
    expect(closedWhen(catalogued("NTSLA-PERP"))).toBeTypeOf("function");
  });
});

describe("the reference readers wired for each market", () => {
  const clock = new ManualClock(WEDNESDAY_MIDDAY);
  const sol = { read: async (): Promise<Reference> => ({ ok: true, price: dollars(150) }) };
  const links = () => ({ link: () => new Link(), maxAgeMs: 3_000, clock });

  it("keeps SOL on the reader it was given and follows no feed for it", async () => {
    const solPerp = enabledMarkets({ ENABLED_MARKETS: "SOL" });
    const wired = wireMarketReferences(solPerp, sol, links());
    expect(wired.feeds).toEqual([]);
    expect(await wired.references.read("NSOL-PERP")).toEqual({ ok: true, price: dollars(150) });
    expect(await wired.references.read("NSOL-NUSD")).toEqual({ ok: true, price: dollars(150) });
  });

  it("follows one feed for each other perpetual, and says there is no price before one arrives", async () => {
    const markets = enabledMarkets({ ENABLED_MARKETS: "SOL,BTC,XAU" });
    const wired = wireMarketReferences(markets, sol, links());
    expect(wired.feeds).toHaveLength(2);
    expect(await wired.references.read("NBTC-PERP")).toEqual({
      ok: false,
      reason: "no MagicBlock price has arrived yet",
    });
  });

  it("stops the start for a perpetual that has no rollup to read from, naming it", () => {
    const markets = enabledMarkets({ ENABLED_MARKETS: "XAU" });
    expect(() => wireMarketReferences(markets, sol, { maxAgeMs: 3_000, clock })).toThrow(
      "cannot cover NXAU-PERP",
    );
  });

  it("leaves a market that is not a perpetual and not SOL without a reader", async () => {
    const spot: MarketConfig = {
      ...enabledMarkets({ ENABLED_MARKETS: "BTC" })[0],
      id: "NBTC-NUSD",
      kind: "spot",
    };
    const wired = wireMarketReferences([spot], sol, links());
    expect(await wired.references.read("NBTC-NUSD")).toEqual({
      ok: false,
      reason: "no reference price source is set for NBTC-NUSD",
    });
  });
});
