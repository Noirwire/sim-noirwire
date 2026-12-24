import { describe, expect, it } from "vitest";
import { ProgramMaker } from "../src/bots/program-maker.js";
import { SCALE } from "../src/engine/money.js";
import type { FakeProgram } from "./program-fake.js";
import { freshProgram, testConfig } from "./program-helpers.js";
import { seededRandom } from "./quote-plan-helpers.js";

const MARKETS = 11;
const TOTAL_LIMIT = 1_200n * SCALE;

const notionals = (program: FakeProgram): bigint[] =>
  Array.from({ length: MARKETS }, (_, id) => program.notionalOf(id));

const sum = (values: readonly bigint[]): bigint => values.reduce((a, b) => a + b, 0n);

const reducible = (program: FakeProgram, side: "buy" | "sell", marketId: number): bigint => {
  const held = program.positionOf(marketId);
  return side === "buy" ? (held < 0n ? -held : 0n) : held > 0n ? held : 0n;
};

describe("the maker against the program over random prices, sessions and fills", () => {
  it("holds margin, inventory limits and the freshness and session rules after every action", async () => {
    const seen = await runSeeds(1, 40);
    expect(seen.fills).toBeGreaterThan(500);
    expect(seen.peakTotal).toBeGreaterThan(300n * SCALE);
    expect(seen.closedReducing).toBeGreaterThan(0);
    expect(seen.halted).toBeGreaterThan(0);
  });
});

interface Coverage {
  fills: number;
  peakTotal: bigint;
  closedReducing: number;
  halted: number;
}

const runSeeds = async (first: number, last: number): Promise<Coverage> => {
  const config = testConfig({ maxWritesPerRound: 200 });
  const limits = config.markets.map((market) => market.maxPosition);
  const seen: Coverage = { fills: 0, peakTotal: 0n, closedReducing: 0, halted: 0 };
  for (let seed = first; seed <= last; seed += 1) {
    const random = seededRandom(seed * 104_729);
    const between = (low: number, high: number): number => low + random() * (high - low);
    const program = freshProgram(Math.round(between(200, 900)));
    const start = [...program.markets.values()].map((market) => market.price);
    const clock = { now: 1_000_000 };
    const maker = new ProgramMaker(
      program,
      config,
      () => {},
      () => clock.now,
    );

    for (let step = 0; step < 40; step += 1) {
      clock.now += Math.round(between(1_000, 15_000));
      for (const [id, market] of program.markets) {
        if (random() < 0.35) {
          const moved = BigInt(Math.round(1_000_000 * (1 + between(-0.02, 0.02))));
          const price = (market.price * moved) / SCALE;
          const origin = start[id]!;
          market.price = price < (origin * 92n) / 100n ? (origin * 92n) / 100n : price;
          market.price =
            market.price > (origin * 108n) / 100n ? (origin * 108n) / 100n : market.price;
          market.price -= market.price % market.tickSize;
        }
        if (random() < 0.06) market.fresh = !market.fresh;
        if (random() < 0.06 && id >= 4)
          market.session = market.session === "open" ? "closed" : "open";
      }
      expect(program.equity()).toBeGreaterThanOrEqual(program.maintenanceMargin());

      await maker.round();
      const second = await maker.round();
      if (second.halted !== null) seen.halted += 1;
      expect(program.refusals).toEqual([]);
      for (const order of program.orders.values()) {
        const market = program.markets.get(order.marketId)!;
        expect(market.fresh && program.allFresh(order.marketId)).toBe(true);
        if (market.session === "closed") {
          seen.closedReducing += 1;
          expect(order.size).toBeLessThanOrEqual(reducible(program, order.side, order.marketId));
        }
      }
      expect(program.orders.size).toBeLessThanOrEqual(56);

      const startNotionals = notionals(program);
      const startTotal = sum(startNotionals);
      const attack = [...program.orders.values()];
      const exposed = (id: number): "buy" | "sell" =>
        program.positionOf(id) > 0n
          ? "buy"
          : program.positionOf(id) < 0n
            ? "sell"
            : random() < 0.5
              ? "buy"
              : "sell";
      const sides = Array.from({ length: MARKETS }, (_, id) => exposed(id));
      const worstWay = random() < 0.5;
      const queue = attack
        .filter((order) => !worstWay || order.side === sides[order.marketId])
        .sort(() => random() - 0.5);
      for (const order of queue) {
        const marginOkBefore = program.equity() >= program.initialMargin();
        const exposureBefore = sum(notionals(program));
        const want =
          random() < 0.6 ? order.size : BigInt(Math.floor(random() * Number(order.size)));
        const got = program.fill(order.orderId, want);
        seen.fills += got > 0n ? 1 : 0;
        const total = sum(notionals(program));
        if (total > seen.peakTotal) seen.peakTotal = total;
        expect(program.equity()).toBeGreaterThanOrEqual(program.maintenanceMargin());
        if (marginOkBefore)
          expect(program.equity()).toBeGreaterThanOrEqual(program.initialMargin());
        else expect(sum(notionals(program))).toBeLessThanOrEqual(exposureBefore + 1n);
        const after = notionals(program);
        after.forEach((value, id) => {
          const ceiling = startNotionals[id]! > limits[id]! ? startNotionals[id]! : limits[id]!;
          expect(value).toBeLessThanOrEqual(ceiling + 1n);
        });
        const ceiling = startTotal > TOTAL_LIMIT ? startTotal : TOTAL_LIMIT;
        expect(sum(after)).toBeLessThanOrEqual(ceiling + BigInt(MARKETS));
      }
    }
  }
  return seen;
};
