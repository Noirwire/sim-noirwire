import { describe, expect, it } from "vitest";
import { ProgramMaker } from "../src/bots/program-maker.js";
import { freshProgram, testConfig, usd } from "./program-helpers.js";
import type { FakeProgram } from "./program-fake.js";

const setup = (overrides: Parameters<typeof testConfig>[0] = {}) => {
  const program = freshProgram();
  const lines: string[] = [];
  const clock = { now: 1_000_000 };
  const config = testConfig({ maxWritesPerRound: 100, ...overrides });
  const maker = new ProgramMaker(
    program,
    config,
    (line) => lines.push(line),
    () => clock.now,
  );
  return { program, lines, clock, maker };
};

const restingIn = (program: FakeProgram, marketId: number) =>
  [...program.orders.values()].filter((order) => order.marketId === marketId);

const waitsIn = (lines: readonly string[]): (string | undefined)[] =>
  lines.filter((entry) => entry.includes("refused")).map((entry) => /for (\d+) s/.exec(entry)?.[1]);

describe("keeping quotes current", () => {
  it("places every market's ladder on the first round and touches nothing on the next", async () => {
    const { program, maker } = setup();
    const first = await maker.round();
    expect(first.placed).toBeGreaterThan(20);
    expect(first.refused).toHaveLength(0);
    const calls = program.calls.length;
    const second = await maker.round();
    expect(second.writes).toBe(0);
    expect(program.calls).toHaveLength(calls);
  });

  it("replaces only the market whose price moved", async () => {
    const { program, maker } = setup();
    await maker.round();
    program.calls.length = 0;
    program.markets.get(4)!.price = usd(120.4);
    await maker.round();
    expect(new Set(program.calls.map((call) => call.marketId))).toEqual(new Set([4]));
    expect(program.calls[0]).toEqual({ kind: "cancelAll", marketId: 4 });
  });

  it("leaves a ladder alone while the price drifts less than the threshold", async () => {
    const { program, maker } = setup();
    await maker.round();
    program.calls.length = 0;
    program.markets.get(0)!.price = usd(150.1);
    await maker.round();
    expect(program.calls).toHaveLength(0);
  });

  it("never makes more writes in a round than it is allowed, and finishes over the next rounds", async () => {
    const { program, maker } = setup({ maxWritesPerRound: 8 });
    for (let round = 0; round < 12; round += 1) {
      const report = await maker.round();
      expect(report.writes).toBeLessThanOrEqual(8);
    }
    for (let marketId = 0; marketId < 11; marketId += 1) {
      expect(restingIn(program, marketId).length).toBeGreaterThan(0);
    }
    expect((await maker.round()).writes).toBe(0);
  });
});

describe("pulling quotes", () => {
  it("takes the opening quotes off a market whose session closes, and keeps the ones that cut", async () => {
    const { program, maker } = setup();
    program.positions.set(5, { size: usd(0.2), entry: usd(250) });
    await maker.round();
    expect(restingIn(program, 5).some((order) => order.side === "buy")).toBe(true);
    program.markets.get(5)!.session = "closed";
    await maker.round();
    const left = restingIn(program, 5);
    expect(left.length).toBeGreaterThan(0);
    expect(left.every((order) => order.side === "sell")).toBe(true);
    expect(program.refusals).toHaveLength(0);
  });

  it("takes every order off when a market with a position loses its price", async () => {
    const { program, maker } = setup();
    program.positions.set(2, { size: usd(0.1), entry: usd(3_000) });
    await maker.round();
    program.markets.get(2)!.fresh = false;
    const report = await maker.round();
    expect(report.halted).not.toBeNull();
    expect(program.orders.size).toBe(0);
  });

  it("pulls first when the call budget is short", async () => {
    const { program, maker } = setup({ maxWritesPerRound: 7 });
    for (let round = 0; round < 12; round += 1) await maker.round();
    program.markets.get(9)!.fresh = false;
    program.markets.get(0)!.price = usd(155);
    const report = await maker.round();
    expect(restingIn(program, 9)).toHaveLength(0);
    expect(report.writes).toBeLessThanOrEqual(7);
  });
});

describe("a refusal", () => {
  it("is logged with its reason, and the market is left alone until the wait is over", async () => {
    const { program, maker, lines, clock } = setup();
    program.refuseNext.push({ marketId: 2, reason: "stale-price" });
    const first = await maker.round();
    expect(first.refused).toEqual([{ marketId: 2, reason: "stale-price" }]);
    const line = lines.find((entry) => entry.includes("refused"));
    expect(line).toContain("ETH");
    expect(line).toContain("not fresh");
    expect(line).toContain("5 s");
    program.calls.length = 0;
    clock.now += 1_000;
    await maker.round();
    expect(program.calls.filter((call) => call.marketId === 2)).toHaveLength(0);
    clock.now += 5_000;
    await maker.round();
    expect(restingIn(program, 2).length).toBeGreaterThan(0);
  });

  it("makes each wait longer than the last, up to the limit", async () => {
    const { program, maker, lines, clock } = setup();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      program.refuseNext.push({ marketId: 2, reason: "rejected" });
      await maker.round();
      clock.now += 200_000;
    }
    expect(waitsIn(lines)).toEqual(["5", "10", "20"]);
  });

  it("starts the wait over once a market has taken its whole ladder", async () => {
    const { program, maker, lines, clock } = setup();
    program.refuseNext.push({ marketId: 2, reason: "rejected" });
    await maker.round();
    clock.now += 11_000;
    await maker.round();
    clock.now += 11_000;
    program.markets.get(2)!.price = usd(3_012);
    await maker.round();
    program.refuseNext.push({ marketId: 2, reason: "rejected" });
    program.markets.get(2)!.price = usd(3_024);
    clock.now += 11_000;
    await maker.round();
    expect(waitsIn(lines)).toEqual(["5", "5"]);
  });

  it("names each reason in its own words", async () => {
    const { program, maker, lines } = setup();
    program.refuseNext.push(
      { marketId: 0, reason: "show-cap" },
      { marketId: 1, reason: "closed-session" },
    );
    await maker.round();
    expect(lines.find((entry) => entry.includes("SOL"))).toContain("above the market's show cap");
    expect(lines.find((entry) => entry.includes("BTC"))).toContain("session is closed");
  });
});

describe("a cancel that fails", () => {
  it("leaves its orders standing and plans the rest around them", async () => {
    const { program, maker, lines } = setup();
    await maker.round();
    const before = restingIn(program, 0).length;
    program.failNext.push({ kind: "cancelAll", marketId: 0 });
    program.markets.get(0)!.price = usd(150.5);
    program.markets.get(1)!.price = usd(60_250);
    const report = await maker.round();
    expect(restingIn(program, 0)).toHaveLength(before);
    expect(report.refused.some((entry) => entry.marketId === 0)).toBe(true);
    expect(lines.some((entry) => entry.includes("cancel failed"))).toBe(true);
    expect(restingIn(program, 1).length).toBeGreaterThan(0);
  });
});

describe("transport failures", () => {
  it("count as a refusal and are logged", async () => {
    const { program, maker, lines } = setup();
    program.failNext.push({ kind: "place", marketId: 3 });
    const report = await maker.round();
    expect(report.refused).toEqual([{ marketId: 3, reason: "failed call" }]);
    expect(lines.find((entry) => entry.includes("HYPE"))).toContain("call to the program failed");
  });
});
