import { describe, expect, it } from "vitest";
import { SCALE } from "../src/engine/money.js";
import { planProgramQuotes } from "../src/markets/program-plan.js";
import { MAX_RESTING_ORDERS } from "../src/markets/quote-plan.js";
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
  it("quotes both sides of every market, within the order limit", async () => {
    const program = freshProgram();
    const plan = await planOf(program);
    expect(plan.halted).toBeNull();
    for (let marketId = 0; marketId < 11; marketId += 1) {
      expect(sizeSum(plan, marketId, "buy")).toBeGreaterThan(0n);
      expect(sizeSum(plan, marketId, "sell")).toBeGreaterThan(0n);
    }
    expect(plan.orders.length).toBeLessThanOrEqual(MAX_RESTING_ORDERS);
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

  it("shows only a quote that cuts the position, never larger than it", async () => {
    const program = freshProgram();
    program.markets.get(5)!.session = "closed";
    program.positions.set(5, { size: usd(0.2), entry: usd(250) });
    const plan = await planOf(program);
    const mine = plan.orders.filter((order) => order.marketId === 5);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((order) => order.side === "sell")).toBe(true);
    expect(sizeSum(plan, 5, "sell")).toBeLessThanOrEqual(usd(0.2));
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
