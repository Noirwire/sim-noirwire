import { describe, expect, it } from "vitest";
import { makerTraderKey } from "../src/bots/bot-traders.js";
import { HouseMaker } from "../src/bots/house-maker.js";
import { ManualClock } from "../src/engine/clock.js";
import { MemoryVenue } from "../src/engine/memory-venue.js";
import { marketByPerpetualId } from "../src/markets/catalogue.js";
import type { CurveState } from "../src/markets/curve-book.js";
import { enabledMarkets } from "../src/markets/enabled-markets.js";
import { closedWhen } from "../src/markets/sessions.js";
import { dollars } from "./helpers.js";

const WEDNESDAY_MIDDAY = Date.parse("2026-12-23T17:00:00Z");
const SATURDAY_NOON = Date.parse("2026-12-19T17:00:00Z");

const rig = async (symbol: string, startMs: number) => {
  const clock = new ManualClock(startMs);
  const [config] = enabledMarkets({ ENABLED_MARKETS: symbol }).filter(
    (market) => market.kind === "perp",
  );
  const listed = marketByPerpetualId(config.id);
  if (!listed) throw new Error(`no market ${config.id}`);
  const venue = new MemoryVenue({ clock, markets: [config] });
  const curves: CurveState[] = [];
  const quoter = new HouseMaker({
    market: config.id,
    kind: config.kind,
    baseToken: config.base,
    quoteToken: config.quote,
    levels: 2,
    spreadBps: 15,
    levelStepBps: 5,
    baseSizePerLevel: config.lotSize * 10_000n,
    requoteThresholdBps: 6,
    requoteIntervalMs: 10_000,
    positionLimitNotional: dollars(5_000),
    maxSkewBps: 20,
    lotSize: config.lotSize,
    startingQuoteBalance: dollars(100_000),
    startingBaseBalance: 0n,
    clock,
    marketClosed: closedWhen(listed),
    onCurveState: (state) => curves.push(state),
  });
  await quoter.ensureOpen(venue);
  await venue.publishPrice(config.id, dollars(412.5), clock.nowMs());
  const resting = async () => (await venue.traderState(makerTraderKey(config.id))).openOrders;
  return { clock, venue, quoter, curves, resting, id: config.id };
};

describe("a maker with the risk rules off", () => {
  it("quotes a stock market in its session and pulls its quotes when the weekend begins", async () => {
    const world = await rig("TSLA", WEDNESDAY_MIDDAY);
    await world.quoter.tick(world.venue);
    expect((await world.resting()).length).toBeGreaterThan(0);

    world.clock.set(SATURDAY_NOON);
    await world.venue.publishPrice(world.id, dollars(412.5), world.clock.nowMs());
    await world.quoter.tick(world.venue);

    expect(await world.resting()).toEqual([]);
    expect(world.curves.at(-1)?.reason).toBe("market-closed");
  });

  it("places no quotes at all while the weekend lasts", async () => {
    const world = await rig("TSLA", SATURDAY_NOON);
    for (let tick = 0; tick < 3; tick += 1) {
      world.clock.advance(11_000);
      await world.venue.publishPrice(world.id, dollars(412.5), world.clock.nowMs());
      await world.quoter.tick(world.venue);
    }

    expect(await world.resting()).toEqual([]);
    expect(world.curves.at(-1)?.reason).toBe("market-closed");
  });

  it("keeps quoting an always-open market over the same weekend", async () => {
    const world = await rig("SOL", SATURDAY_NOON);
    await world.venue.publishPrice(world.id, dollars(150), world.clock.nowMs());
    await world.quoter.tick(world.venue);

    expect((await world.resting()).length).toBeGreaterThan(0);
    expect(world.curves.at(-1)?.reason).toBeNull();
  });
});
