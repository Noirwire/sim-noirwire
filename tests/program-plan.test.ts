import { describe, expect, it } from "vitest";
import { SCALE } from "../src/engine/money.js";
import { planProgramQuotes } from "../src/markets/program-plan.js";
import {
  freshProgram,
  planOf,
  sizeSum,
  testConfig,
  usd,
  worstCaseNotional,
} from "./program-helpers.js";

const capacityLessSafety = (equity: bigint): bigint => (equity * 5n * 9n) / 10n;

describe("the plan for all eleven markets from one budget", () => {
  it("quotes both sides of every market, with no limit on the orders of all markets together", async () => {
    const program = freshProgram();
    const plan = await planOf(program);
    expect(plan.halted).toBeNull();
    for (let marketId = 0; marketId < 11; marketId += 1) {
      expect(sizeSum(plan, marketId, "buy")).toBeGreaterThan(0n);
      expect(sizeSum(plan, marketId, "sell")).toBeGreaterThan(0n);
    }
    expect(plan.orders.length).toBe(66);
  });

  it("keeps each market within its own open order limit, the outermost levels dropped first", async () => {
    const program = freshProgram();
    program.markets.get(3)!.maxOpenOrders = 3;
    const plan = await planOf(program);
    const mine = plan.orders.filter((order) => order.marketId === 3);
    expect(mine).toHaveLength(3);
    const full = (await planOf(freshProgram())).orders.filter((order) => order.marketId === 3);
    const inner = (side: "buy" | "sell") => full.find((order) => order.side === side)!.price;
    expect(mine.some((order) => order.price === inner("buy"))).toBe(true);
    expect(mine.some((order) => order.price === inner("sell"))).toBe(true);
  });

  it("shows no order under a market's least size, and none the program would refuse for it", async () => {
    const program = freshProgram();
    program.markets.get(0)!.minSize = 10n * SCALE;
    const plan = await planOf(program);
    expect(plan.orders.some((order) => order.marketId === 0)).toBe(false);
    for (const order of plan.orders) {
      expect(await program.placeSharedPostOnly(order)).toMatchObject({ accepted: true });
    }
  });

  it("shows no order under a market's least notional", async () => {
    const program = freshProgram();
    program.markets.get(0)!.minOrderNotional = 40n * SCALE;
    const plan = await planOf(program);
    const mine = plan.orders.filter((order) => order.marketId === 0);
    expect(mine.length).toBeGreaterThan(0);
    for (const order of mine) {
      expect(order.size * order.price).toBeGreaterThanOrEqual(40n * SCALE * SCALE);
    }
  });

  it("holds the worst case of every market filling its worst way inside the total inventory limit", async () => {
    const program = freshProgram();
    const plan = await planOf(program);
    const worst = worstCaseNotional(program, plan);
    expect(worst).toBeLessThanOrEqual(1_200n * SCALE);
    expect(worst).toBeLessThanOrEqual(capacityLessSafety(program.equity()));
    const resting = plan.orders.reduce(
      (sum, order) => sum + (order.size * order.price) / SCALE,
      0n,
    );
    expect(resting).toBeGreaterThan(worst);
  });

  it("shows no order above a market's show cap", async () => {
    const program = freshProgram();
    for (const market of program.markets.values()) market.maxOrderNotional = 5n * SCALE;
    const plan = await planOf(program);
    expect(plan.orders.length).toBeGreaterThan(0);
    for (const order of plan.orders) {
      expect((order.size * order.price) / SCALE).toBeLessThanOrEqual(5n * SCALE);
    }
  });
});

describe("a price that is not fresh", () => {
  it("quotes nothing in that market and goes on in the others", async () => {
    const program = freshProgram();
    program.markets.get(4)!.fresh = false;
    const plan = await planOf(program);
    expect(plan.orders.some((order) => order.marketId === 4)).toBe(false);
    expect(plan.orders.some((order) => order.marketId === 0)).toBe(true);
  });

  it("quotes nothing anywhere while a market with a position has no fresh price", async () => {
    const program = freshProgram();
    program.positions.set(2, { size: usd(0.05), entry: usd(3_000) });
    program.markets.get(2)!.fresh = false;
    const plan = await planOf(program);
    expect(plan.orders).toHaveLength(0);
    expect(plan.halted).toContain("market 2");
  });

  it("treats a price older than the age limit as not fresh even when the program says fresh", async () => {
    const program = freshProgram();
    const markets = await program.readMarkets();
    markets[1]!.priceAgeMs = 60_000;
    const plan = planProgramQuotes({
      config: testConfig(),
      markets,
      account: await program.readAccount(),
      volatilityBps: new Map(),
      pulled: new Set(),
    });
    expect(plan.orders.some((order) => order.marketId === 1)).toBe(false);
  });
});

describe("a market with missing data", () => {
  it("is not quoted, and says why", async () => {
    const program = freshProgram();
    program.unread.add(3);
    const plan = await planOf(program);
    expect(plan.orders.some((order) => order.marketId === 3)).toBe(false);
    expect(plan.reasons.get(3)).toBe("no-data");
  });

  it("halts everything when a market with a position is missing", async () => {
    const program = freshProgram();
    program.positions.set(3, { size: usd(1), entry: usd(40) });
    program.unread.add(3);
    expect((await planOf(program)).halted).not.toBeNull();
  });
});

describe("a closed session", () => {
  it("shows no opening quote on a flat market", async () => {
    const program = freshProgram();
    program.markets.get(5)!.session = "closed";
    const plan = await planOf(program);
    expect(plan.orders.some((order) => order.marketId === 5)).toBe(false);
  });

  it("shows not even a quote that cuts the position, which the program refuses too", async () => {
    const program = freshProgram();
    program.markets.get(5)!.session = "closed";
    program.positions.set(5, { size: usd(0.2), entry: usd(250) });
    const plan = await planOf(program);
    expect(plan.orders.some((order) => order.marketId === 5)).toBe(false);
    expect(plan.reasons.get(5)).toBe("closed-session");
  });

  it("shows nothing, and says why, where the program takes no new order for another reason", async () => {
    const program = freshProgram();
    program.markets.get(7)!.refusedBecause = "the market takes reduce-only orders alone";
    const plan = await planOf(program);
    expect(plan.orders.some((order) => order.marketId === 7)).toBe(false);
    expect(plan.reasons.get(7)).toBe("the market takes reduce-only orders alone");
    expect(plan.orders.some((order) => order.marketId === 6)).toBe(true);
  });

  it("shows nothing on a market that is winding down, and says so", async () => {
    const program = freshProgram();
    program.markets.get(7)!.refusedBecause = "the market is winding down";
    const plan = await planOf(program);
    expect(plan.orders.some((order) => order.marketId === 7)).toBe(false);
    expect(plan.reasons.get(7)).toBe("the market is winding down");
  });

  it("shows nothing while the market is reopening", async () => {
    const program = freshProgram();
    program.markets.get(5)!.session = "reopening";
    program.positions.set(5, { size: usd(0.2), entry: usd(250) });
    const plan = await planOf(program);
    expect(plan.orders.some((order) => order.marketId === 5)).toBe(false);
    expect(plan.reasons.get(5)).toBe("reopening");
  });

  it("quotes wider just after the session opened, by less as the half hour passes", async () => {
    const bestAsk = async (sinceOpenMs: number | null): Promise<bigint> => {
      const program = freshProgram();
      program.markets.get(5)!.sinceOpenMs = sinceOpenMs;
      const plan = await planOf(program);
      return plan.orders
        .filter((order) => order.marketId === 5 && order.side === "sell")
        .reduce((best, order) => (order.price < best ? order.price : best), 10n ** 18n);
    };
    const settled = await bestAsk(null);
    const justOpened = await bestAsk(60_000);
    const later = await bestAsk(20 * 60_000);
    expect(justOpened).toBeGreaterThan(later);
    expect(later).toBeGreaterThan(settled);
    expect(await bestAsk(31 * 60_000)).toBe(settled);
  });
});

describe("initial margin at placement", () => {
  it("shows nothing the program would refuse because a one-lot fill would break initial margin", async () => {
    const program = freshProgram();
    program.positions.set(1, { size: usd(0.05), entry: usd(60_000) });
    program.positions.set(2, { size: usd(0.02), entry: usd(3_000) });
    program.markets.get(1)!.price = usd(59_400);
    program.markets.get(1)!.maxOrderNotional = 100_000n * SCALE;
    expect(program.equity()).toBeLessThan(program.initialMargin());
    const plan = await planOf(program);
    for (const order of plan.orders) {
      expect(await program.placeSharedPostOnly(order)).toMatchObject({ accepted: true });
    }
    expect(program.refusals).toEqual([]);
  });
});

describe("inventory", () => {
  it("sits the side that adds further from the price than the side that cuts, and smaller", async () => {
    const program = freshProgram();
    const flat = await planOf(program);
    program.positions.set(0, { size: usd(1.5), entry: usd(150) });
    const long = await planOf(program);
    const bestBid = (plan: typeof flat): bigint =>
      plan.orders
        .filter((o) => o.marketId === 0 && o.side === "buy")
        .reduce((a, o) => (o.price > a ? o.price : a), 0n);
    expect(bestBid(long)).toBeLessThan(bestBid(flat));
    expect(sizeSum(long, 0, "buy")).toBeLessThan(sizeSum(flat, 0, "buy"));
  });

  it("stops adding to a market at its limit", async () => {
    const program = freshProgram();
    program.positions.set(0, { size: usd(2), entry: usd(150) });
    const plan = await planOf(program);
    expect(sizeSum(plan, 0, "buy")).toBe(0n);
    expect(sizeSum(plan, 0, "sell")).toBeGreaterThan(0n);
  });

  it("keeps the total of all positions inside the total limit", async () => {
    const program = freshProgram();
    program.positions.set(0, { size: usd(2), entry: usd(150) });
    program.positions.set(1, { size: usd(0.005), entry: usd(60_000) });
    program.positions.set(2, { size: usd(0.1), entry: usd(3_000) });
    program.positions.set(8, { size: usd(0.3), entry: usd(600) });
    const plan = await planOf(program);
    expect(worstCaseNotional(program, plan)).toBeLessThanOrEqual(1_200n * SCALE);
  });

  it("adds nothing when the positions alone are past the total limit", async () => {
    const program = freshProgram();
    for (const id of [0, 1, 2, 8, 9]) {
      program.positions.set(id, {
        size: usd(id === 1 ? 0.005 : 1),
        entry: program.markets.get(id)!.price,
      });
    }
    const plan = await planOf(program, testConfig({ totalInventoryLimit: 100n * SCALE }));
    for (const order of plan.orders) {
      const position = program.positionOf(order.marketId);
      const reducing = order.side === "buy" ? position < 0n : position > 0n;
      expect(reducing).toBe(true);
      expect(order.size).toBeLessThanOrEqual(position < 0n ? -position : position);
    }
  });
});

describe("the spread", () => {
  it("widens with volatility", async () => {
    const program = freshProgram();
    const calm = await planOf(program);
    const wild = await planOf(program, testConfig(), { volatilityBps: new Map([[0, 80]]) });
    const bestAsk = (plan: typeof calm): bigint =>
      plan.orders
        .filter((o) => o.marketId === 0 && o.side === "sell")
        .reduce((a, o) => (o.price < a ? o.price : a), 10n ** 18n);
    expect(bestAsk(wild)).toBeGreaterThan(bestAsk(calm));
  });

  it("pulls a market whose price is moving too fast", async () => {
    const plan = await planOf(freshProgram(), testConfig(), { pulled: new Set([1]) });
    expect(plan.orders.some((order) => order.marketId === 1)).toBe(false);
    expect(plan.orders.some((order) => order.marketId === 0)).toBe(true);
  });
});
