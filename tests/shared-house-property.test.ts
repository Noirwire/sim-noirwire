import { describe, expect, it } from "vitest";
import type { Venue } from "../src/engine/types.js";
import { MARKET_CATALOGUE } from "../src/markets/catalogue.js";
import { seededRandom } from "./quote-plan-helpers.js";
import {
  REFERENCE_PRICES,
  type Verdict,
  breachesOf,
  buildHouse,
  closesWithSessions,
} from "./shared-house-helpers.js";

const VERDICTS: readonly Verdict[] = [
  "quote",
  "quote",
  "quote",
  "quote",
  "closed",
  "stood-down",
  "no-reference",
];

const failingCancels =
  (failing: Set<string>) =>
  (venue: Venue): Venue =>
    new Proxy(venue, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (property === "cancelAll") {
          return async (trader: string, market: string) => {
            if (failing.has(market)) throw new Error("the cancel was not answered");
            return (value as Venue["cancelAll"]).call(target, trader, market);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

describe("the shared house against the memory venue over random cycles", () => {
  it("holds the order limit, the margin, the caps and the grid after every cycle", async () => {
    let failures = 0;
    for (let seed = 1; seed <= 24; seed += 1) {
      const random = seededRandom(seed * 7_919);
      const pick = (low: number, high: number): number => low + random() * (high - low);
      const failing = new Set<string>();
      const house = await buildHouse({
        seatUsd: Math.round(pick(120, 900)),
        wrap: failingCancels(failing),
      });
      const prices = new Map(
        MARKET_CATALOGUE.map((market) => [market.symbol, REFERENCE_PRICES[market.symbol]!]),
      );
      for (let step = 0; step < 22; step += 1) {
        for (const market of MARKET_CATALOGUE) {
          if (random() < 0.4) {
            const move = random() < 0.1 ? pick(-0.05, 0.05) : pick(-0.004, 0.004);
            const next = prices.get(market.symbol)! * (1 + move);
            prices.set(market.symbol, next);
            await house.price(market.symbol, next);
          }
          const id = market.trading.marketId;
          if (random() < 0.12)
            house.verdicts.set(id, VERDICTS[Math.floor(random() * VERDICTS.length)]!);
          if (random() < 0.1) house.extraSpread.set(id, pick(0, 25));
        }
        if (random() < 0.7) {
          const market = MARKET_CATALOGUE[Math.floor(random() * MARKET_CATALOGUE.length)]!;
          await house.hit(market.trading.marketId, random() < 0.5 ? "buy" : "sell", pick(20, 220));
        }
        if (random() < 0.25) {
          const verdict = random() < 0.5 ? "closed" : "quote";
          for (const market of MARKET_CATALOGUE.filter(closesWithSessions)) {
            house.verdicts.set(market.trading.marketId, verdict);
          }
        }
        failing.clear();
        if (random() < 0.45) {
          for (const market of MARKET_CATALOGUE) {
            if (random() < 0.35) failing.add(market.trading.marketId);
          }
        }

        const reported = house.errors.length;
        await house.cycle();
        const failed = new Set(house.errors.slice(reported).map(({ market }) => market));
        failures += failed.size;

        expect(await breachesOf(house, failed), `seed ${seed} step ${step}`).toEqual([]);
      }
    }
    expect(failures).toBeGreaterThan(50);
  });

  it("reports a failed cancel and nothing else when nothing is made to fail", async () => {
    const failing = new Set<string>();
    const house = await buildHouse({ wrap: failingCancels(failing) });
    for (let step = 0; step < 6; step += 1) await house.cycle();
    expect(house.errors).toEqual([]);
    failing.add(MARKET_CATALOGUE[1]!.trading.marketId);
    house.verdicts.set(MARKET_CATALOGUE[1]!.trading.marketId, "closed");
    await house.cycle();
    expect(house.errors.map(({ market }) => market)).toEqual([
      MARKET_CATALOGUE[1]!.trading.marketId,
    ]);
  });
});
