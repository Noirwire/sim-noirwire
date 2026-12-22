import { describe, expect, it } from "vitest";
import { MARKET_CATALOGUE } from "../src/markets/catalogue.js";
import { SCALE } from "../src/engine/money.js";
import type { Venue } from "../src/engine/types.js";
import { houseSeatTraderKey } from "../src/bots/bot-traders.js";
import { dollars } from "./helpers.js";
import {
  breachesOf,
  buildHouse,
  closesWithSessions,
  restingBy,
  type House,
} from "./shared-house-helpers.js";

const idOf = (symbol: string): string =>
  MARKET_CATALOGUE.find((market) => market.symbol === symbol)!.trading.marketId;

const cycles = async (house: House, count: number): Promise<void> => {
  for (let turn = 0; turn < count; turn += 1) await house.cycle();
};

const sessionMarkets = MARKET_CATALOGUE.filter(closesWithSessions).map(
  (market) => market.trading.marketId,
);
const alwaysOpen = MARKET_CATALOGUE.filter((market) => !closesWithSessions(market)).map(
  (market) => market.trading.marketId,
);

const orderCount = async (house: House): Promise<number> => (await house.seat()).openOrders.length;

describe("eleven catalogue markets on one 600 USDC seat", () => {
  it("rests at most 56 orders after several cycles, and every market has a level on each side", async () => {
    const house = await buildHouse();
    await cycles(house, 6);

    expect(house.errors).toEqual([]);
    expect(await orderCount(house)).toBe(56);
    expect(await breachesOf(house)).toEqual([]);
    const resting = await restingBy(house);
    for (const market of MARKET_CATALOGUE) {
      const own = resting.get(market.trading.marketId);
      expect(own?.buy, market.symbol).toBeGreaterThanOrEqual(1);
      expect(own?.sell, market.symbol).toBeGreaterThanOrEqual(1);
    }
  });

  it("holds the whole seat in the one account: nothing rests under a seat of a market's own", async () => {
    const house = await buildHouse();
    await cycles(house, 3);
    const alone = await house.memory.traderState("bot:maker:NSOL-PERP");
    expect(alone.openOrders).toHaveLength(0);
    expect((await house.seat()).equity).toBe(dollars(600));
  });

  it("drops the outermost bid level of the markets with the higher ids, as the planner's rule says", async () => {
    const house = await buildHouse();
    await cycles(house, 4);
    const resting = await restingBy(house);
    expect(resting.get(idOf("SOL"))).toEqual({ buy: 3, sell: 3 });
    for (const market of MARKET_CATALOGUE.filter((entry) => entry.id !== 0)) {
      expect(resting.get(market.trading.marketId), market.symbol).toEqual({ buy: 2, sell: 3 });
    }
  });

  it("does not replace orders that have not changed", async () => {
    const house = await buildHouse();
    await cycles(house, 3);
    const before = (await house.seat()).openOrders.map((order) => order.orderId).sort();
    await cycles(house, 2);
    const after = (await house.seat()).openOrders.map((order) => order.orderId).sort();
    expect(after).toEqual(before);
  });

  it("holds the margin: the planned levels sized to the seat add up to most of its quotable capacity", async () => {
    const house = await buildHouse();
    await cycles(house, 4);
    const seat = await house.seat();
    let planned = 0n;
    for (const order of seat.openOrders) {
      planned += ((order.remainingSize * (order.price ?? 0n)) / SCALE) as bigint;
    }
    expect(planned).toBeGreaterThan(dollars(1_000));
    expect(planned).toBeLessThan(dollars(600) * 5n);
  });
});

describe("a session closing and reopening", () => {
  it("hands the stock and metals orders to the markets that stay open in the next cycle, and takes them back", async () => {
    const house = await buildHouse();
    await cycles(house, 4);
    const resting = (): ReturnType<typeof restingBy> => restingBy(house);
    for (const id of alwaysOpen.filter((id) => id !== idOf("SOL"))) {
      expect((await resting()).get(id), id).toEqual({ buy: 2, sell: 3 });
    }

    for (const id of sessionMarkets) house.verdicts.set(id, "closed");
    await house.cycle();
    const closed = await resting();
    for (const id of sessionMarkets) expect(closed.get(id), id).toBeUndefined();
    for (const id of alwaysOpen) expect(closed.get(id), id).toEqual({ buy: 3, sell: 3 });
    expect(await orderCount(house)).toBe(alwaysOpen.length * 6);
    expect(await breachesOf(house)).toEqual([]);

    for (const id of sessionMarkets) house.verdicts.delete(id);
    await house.cycle();
    const reopened = await resting();
    expect(await orderCount(house)).toBe(56);
    for (const id of sessionMarkets) expect(reopened.get(id), id).toBeDefined();
    for (const id of alwaysOpen.filter((id) => id !== idOf("SOL"))) {
      expect(reopened.get(id), id).toEqual({ buy: 2, sell: 3 });
    }
    expect(await breachesOf(house)).toEqual([]);
    expect(house.errors).toEqual([]);
  });

  it("gives a market with no reference price no levels and spends its share elsewhere", async () => {
    const house = await buildHouse();
    await cycles(house, 4);
    house.verdicts.set(idOf("BTC"), "no-reference");
    await house.cycle();
    const resting = await restingBy(house);
    expect(resting.get(idOf("BTC"))).toBeUndefined();
    expect(await orderCount(house)).toBeLessThanOrEqual(56);
    expect(await orderCount(house)).toBeGreaterThan(50);
    expect(await breachesOf(house)).toEqual([]);
  });
});

describe("a market standing down", () => {
  it("frees its orders and its margin for the others in the same cycle", async () => {
    const house = await buildHouse();
    await cycles(house, 4);
    const before = await orderCount(house);
    house.verdicts.set(idOf("ETH"), "stood-down");
    await house.cycle();
    const resting = await restingBy(house);
    expect(resting.get(idOf("ETH"))).toBeUndefined();
    expect(await orderCount(house)).toBeGreaterThan(before - 5);
    expect(await orderCount(house)).toBeLessThanOrEqual(56);
    expect(await breachesOf(house)).toEqual([]);

    house.verdicts.delete(idOf("ETH"));
    await house.cycle();
    expect((await restingBy(house)).get(idOf("ETH"))).toEqual({ buy: 2, sell: 3 });
  });
});

describe("a fill that uses margin", () => {
  it("shrinks the plan on the other markets in the next cycle", async () => {
    const house = await buildHouse({ seatUsd: 250 });
    await cycles(house, 4);
    const bidSize = async (id: string): Promise<bigint> =>
      (await house.seat()).openOrders
        .filter((order) => order.market === id && order.side === "buy")
        .reduce((sum, order) => sum + order.remainingSize, 0n);
    const before = await bidSize(idOf("ETH"));
    expect(before).toBeGreaterThan(0n);

    await house.hit(idOf("SOL"), "sell", 130);
    expect((await house.seat()).positions[idOf("SOL")]?.size).toBeGreaterThan(0n);
    await house.cycle();

    expect(await bidSize(idOf("ETH"))).toBeLessThan(before);
    expect(await breachesOf(house)).toEqual([]);
  });

  it("quotes the market that was hit around its new position, and keeps within the cap", async () => {
    const house = await buildHouse();
    await cycles(house, 4);
    await house.hit(idOf("BTC"), "sell", 140);
    await cycles(house, 2);
    const seat = await house.seat();
    expect(seat.positions[idOf("BTC")]?.size).toBeGreaterThan(0n);
    expect(await breachesOf(house)).toEqual([]);
    expect(await orderCount(house)).toBeLessThanOrEqual(56);
  });
});

/** A venue whose cancel of the named markets fails while `failing` holds them. */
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

describe("a cancel that fails", () => {
  it("leaves its orders counted, skips its placements, and plans the others within what is free", async () => {
    const failing = new Set<string>();
    const house = await buildHouse({ wrap: failingCancels(failing) });
    for (const id of sessionMarkets) house.verdicts.set(id, "closed");
    await cycles(house, 4);
    expect(await orderCount(house)).toBe(alwaysOpen.length * 6);

    failing.add(idOf("BTC"));
    for (const id of sessionMarkets) house.verdicts.delete(id);
    await house.cycle();

    const resting = await restingBy(house);
    expect(resting.get(idOf("BTC"))).toEqual({ buy: 3, sell: 3 });
    expect(await orderCount(house)).toBeLessThanOrEqual(56);
    expect(await breachesOf(house)).toEqual([]);
    expect(house.errors.map(({ market }) => market)).toContain(idOf("BTC"));
  });

  it("holds the limits when the cancel that fails is of a market that is closing", async () => {
    const failing = new Set<string>();
    const house = await buildHouse({ wrap: failingCancels(failing) });
    await cycles(house, 4);

    failing.add(idOf("NVDA"));
    for (const id of sessionMarkets) house.verdicts.set(id, "closed");
    await house.cycle();

    expect((await restingBy(house)).get(idOf("NVDA"))).toBeDefined();
    expect(await orderCount(house)).toBeLessThanOrEqual(56);
    expect(await breachesOf(house)).toEqual([]);

    failing.clear();
    await house.cycle();
    expect((await restingBy(house)).get(idOf("NVDA"))).toBeUndefined();
    expect(await breachesOf(house)).toEqual([]);
  });

  it("does not place on a market whose cancel failed, so its stale ladder is all that stands there", async () => {
    const failing = new Set<string>();
    const house = await buildHouse({ wrap: failingCancels(failing) });
    await cycles(house, 4);
    const before = (await house.seat()).openOrders
      .filter((order) => order.market === idOf("SOL"))
      .map((order) => order.orderId)
      .sort();

    failing.add(idOf("SOL"));
    await house.price("SOL", 140);
    await house.cycle();
    const after = (await house.seat()).openOrders
      .filter((order) => order.market === idOf("SOL"))
      .map((order) => order.orderId)
      .sort();
    expect(after).toEqual(before);
    expect(await breachesOf(house)).toEqual([]);
  });
});

describe("the seat of the budget", () => {
  it("is the trader the makers trade from", () => {
    expect(houseSeatTraderKey).toBe("bot:maker");
  });
});
