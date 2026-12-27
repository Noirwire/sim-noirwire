import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LossStopLatch, lossStopPath } from "../src/bots/loss-stop-latch.js";
import { ProgramMaker, type ProgramMakerHooks } from "../src/bots/program-maker.js";
import { freshProgram, testConfig, usd } from "./program-helpers.js";
import type { FakeProgram } from "./program-fake.js";

const WATCH_MS = 10_000;

/**
 * A maker whose first round happens after the prices have been watched for the move window, as the
 * quiet rounds before it would have left it. `watched: false` gives the maker a cold start.
 */
const setup = (
  overrides: Parameters<typeof testConfig>[0] = {},
  hooks: ProgramMakerHooks = {},
  watched = true,
  collateral = 600,
) => {
  const program = freshProgram(collateral);
  const lines: string[] = [];
  const clock = { now: 1_000_000 };
  const config = testConfig({ maxWritesPerRound: 100, ...overrides });
  const made = new ProgramMaker(
    program,
    config,
    (line) => lines.push(line),
    () => clock.now,
    hooks,
  );
  let primed = !watched;
  const maker = {
    withdraw: () => made.withdraw(),
    round: async () => {
      if (!primed) {
        primed = true;
        clock.now -= WATCH_MS;
        await made.round();
        clock.now += WATCH_MS;
      }
      return made.round();
    },
  };
  return { program, lines, clock, maker, made };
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
  it("takes every quote off a market whose session closes, the ones that cut included", async () => {
    const { program, maker } = setup();
    program.positions.set(5, { size: usd(0.2), entry: usd(250) });
    await maker.round();
    expect(restingIn(program, 5).some((order) => order.side === "buy")).toBe(true);
    expect(restingIn(program, 5).some((order) => order.side === "sell")).toBe(true);
    program.markets.get(5)!.session = "closed";
    await maker.round();
    expect(restingIn(program, 5)).toHaveLength(0);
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

describe("a position handed to the seat between rounds", () => {
  const bids = (program: FakeProgram, marketId: number) =>
    restingIn(program, marketId).filter((order) => order.side === "buy");

  it("is read on the next round and the market's ladder is planned around it", async () => {
    const { program, maker } = setup();
    await maker.round();
    const before = bids(program, 2).reduce((total, order) => total + order.size, 0n);
    expect(before).toBeGreaterThan(0n);
    program.positions.set(2, { size: usd(0.1), entry: usd(3_000) });
    program.calls.length = 0;
    const report = await maker.round();
    expect(report.refused).toHaveLength(0);
    expect(program.calls[0]).toEqual({ kind: "cancelAll", marketId: 2 });
    const after = bids(program, 2).reduce((total, order) => total + order.size, 0n);
    expect(after).toBeLessThan(before);
    const asks = restingIn(program, 2).filter((order) => order.side === "sell");
    expect(asks.length).toBeGreaterThan(0);
    expect(program.refusals).toHaveLength(0);
    expect(program.equity()).toBeGreaterThanOrEqual(program.initialMargin());
  });

  it("takes every bid off a market where the handed position is already at its limit", async () => {
    const { program, maker } = setup();
    await maker.round();
    program.positions.set(5, { size: usd(1.2), entry: usd(250) });
    await maker.round();
    expect(bids(program, 5)).toHaveLength(0);
    expect(restingIn(program, 5).some((order) => order.side === "sell")).toBe(true);
    expect(program.refusals).toHaveLength(0);
  });

  it("halts every quote when the handed position is on a market without a fresh price", async () => {
    const { program, maker } = setup();
    await maker.round();
    program.positions.set(3, { size: usd(1), entry: usd(40) });
    program.markets.get(3)!.fresh = false;
    const report = await maker.round();
    expect(report.halted).not.toBeNull();
    expect(program.orders.size).toBe(0);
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
      clock.now += 25_000;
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

describe("a cold start", () => {
  it("shows nothing until the prices have been watched for 10 s, and says so once", async () => {
    const { program, maker, lines, clock } = setup({}, {}, false);
    const first = await maker.round();
    expect(first.placed).toBe(0);
    clock.now += 4_000;
    await maker.round();
    expect(program.orders.size).toBe(0);
    expect(lines.filter((line) => line.includes("watching the prices"))).toHaveLength(1);
    clock.now += 6_000;
    const quoting = await maker.round();
    expect(quoting.placed).toBeGreaterThan(20);
  });

  it("takes off the orders a run before it left standing", async () => {
    const { program, maker } = setup({}, {}, false);
    const stale = await program.placeSharedPostOnly({
      marketId: 0,
      side: "buy",
      price: usd(149),
      size: usd(0.1),
    });
    expect(stale.accepted).toBe(true);
    await maker.round();
    expect(restingIn(program, 0)).toHaveLength(0);
  });

  it("watches a market again when its price comes back after more than a minute without one", async () => {
    const { program, maker, clock } = setup();
    program.markets.get(1)!.fresh = false;
    await maker.round();
    clock.now += 70_000;
    program.markets.get(1)!.fresh = true;
    await maker.round();
    expect(restingIn(program, 1)).toHaveLength(0);
    clock.now += 10_000;
    await maker.round();
    expect(restingIn(program, 1).length).toBeGreaterThan(0);
  });
});

describe("the kill switch", () => {
  const modeIs = (mode: "run" | "reduce" | "stopped") => async () => mode;

  it.each(["reduce", "stopped"] as const)(
    "takes every order off and places none while it is set to %s",
    async (mode) => {
      const hooks = { mode: modeIs("run") };
      const { program, maker, lines } = setup({}, hooks);
      await maker.round();
      expect(program.orders.size).toBeGreaterThan(20);
      hooks.mode = modeIs(mode);
      const report = await maker.round();
      expect(program.orders.size).toBe(0);
      expect(report.placed).toBe(0);
      expect(report.halted).toContain(mode);
      expect(lines.some((line) => line.includes(`kill switch is set to ${mode}`))).toBe(true);
    },
  );

  it("quotes again once it is back at run", async () => {
    const hooks = { mode: modeIs("stopped") };
    const { program, maker } = setup({}, hooks);
    await maker.round();
    expect(program.orders.size).toBe(0);
    hooks.mode = modeIs("run");
    await maker.round();
    expect(program.orders.size).toBeGreaterThan(20);
  });

  it("holds the maker at the soft stop while its file cannot be read", async () => {
    const hooks = {
      mode: (): Promise<"run"> => Promise.reject(new Error("the maker control file is garbled")),
    };
    const { program, maker, lines } = setup({}, hooks);
    await maker.round();
    expect(program.orders.size).toBe(0);
    expect(lines.some((line) => line.includes("kill switch cannot be read"))).toBe(true);
  });
});

describe("the health ping", () => {
  it("follows a round that quoted, and not one that was pulled or stopped", async () => {
    let pings = 0;
    const hooks = { afterGoodRound: () => (pings += 1), mode: async () => "run" as const };
    const { program, maker } = setup({}, hooks);
    await maker.round();
    expect(pings).toBe(1);
    hooks.mode = async () => "stopped" as never;
    await maker.round();
    expect(pings).toBe(1);
    hooks.mode = async () => "run" as const;
    program.refuseNext.push({ marketId: 2, reason: "rejected" });
    program.markets.get(2)!.price = usd(3_010);
    await maker.round();
    expect(pings).toBe(1);
  });
});

describe("shutting down", () => {
  it("cancels every market's orders and names the markets it could not clear", async () => {
    const { program, maker } = setup();
    await maker.round();
    program.failNext.push({ kind: "cancelAll", marketId: 4 });
    const failed = await maker.withdraw();
    expect(failed).toEqual([4]);
    expect(restingIn(program, 4).length).toBeGreaterThan(0);
    expect(program.orders.size).toBe(restingIn(program, 4).length);
  });
});

describe("the loss stop", () => {
  it("keeps quoting while the seat is within the loss limit of its budget", async () => {
    const { program, maker } = setup({}, {}, true, 570);
    const report = await maker.round();
    expect(report.halted).toBeNull();
    expect(program.orders.size).toBeGreaterThan(0);
  });

  it("pulls every quote and stays pulled once equity is past the limit under the budget", async () => {
    const { program, maker, clock } = setup({}, {}, true, 520);
    const report = await maker.round();
    expect(report.halted).toContain("loss stop");
    expect(program.orders.size).toBe(0);
    clock.now += 60_000;
    expect((await maker.round()).halted).toContain("loss stop");
  });

  it("stays pulled when equity recovers above the limit", async () => {
    const { program, maker } = setup({}, {}, true, 520);
    expect((await maker.round()).halted).toContain("loss stop");

    program.credit(usd(100));

    expect((await maker.round()).halted).toContain("loss stop");
    expect(program.orders.size).toBe(0);
  });
});

describe("the loss stop across a restart", () => {
  const dir = join("data-test", `loss-stop-${process.pid}`);
  beforeAll(() => mkdirSync(dir, { recursive: true }));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  let count = 0;
  const latchFile = () => {
    count += 1;
    return lossStopPath(join(dir, `service-${count}`));
  };
  /** The service started again on the same seat and data folder: a new maker, nothing kept in memory. */
  const restarted = (program: FakeProgram, path: string, lines: string[] = []) =>
    new ProgramMaker(
      program,
      testConfig({ maxWritesPerRound: 100 }),
      (line) => lines.push(line),
      () => 1_000_000,
      { lossStop: new LossStopLatch(path) },
    );

  it("stays pulled after a restart with equity recovered, until an operator clears it", async () => {
    const path = latchFile();
    const { program, maker } = setup({}, { lossStop: new LossStopLatch(path) }, true, 520);
    expect((await maker.round()).halted).toContain("loss stop");

    program.credit(usd(100));
    const again = restarted(program, path);
    await again.round();
    const report = await again.round();

    expect(report.halted).toContain("loss stop");
    expect(program.orders.size).toBe(0);

    rmSync(path);
    const cleared = restarted(program, path);
    await cleared.round();
    expect((await cleared.round()).halted).toBeNull();
  });

  it("says how the operator clears it", async () => {
    const path = latchFile();
    const { maker } = setup({}, { lossStop: new LossStopLatch(path) }, true, 520);

    const report = await maker.round();

    expect(report.halted).toContain(path);
  });

  it("holds every quote pulled while the stop's file cannot be read", async () => {
    const path = latchFile();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "not a loss stop");
    const lines: string[] = [];
    const program = freshProgram();
    const maker = restarted(program, path, lines);

    await maker.round();
    const report = await maker.round();

    expect(report.halted).toContain("cannot be read");
    expect(program.orders.size).toBe(0);
  });

  it("writes the stop again on the next round when the first write fails, and stays pulled meanwhile", async () => {
    let writes = 0;
    const kept: bigint[] = [];
    const { program, maker, lines } = setup(
      {},
      {
        lossStop: {
          tripped: async () => kept.length > 0,
          trip: async (equity) => {
            writes += 1;
            if (writes === 1) throw new Error("disk full");
            kept.push(equity);
          },
          where: "the loss stop file",
        },
      },
      true,
      520,
    );

    expect((await maker.round()).halted).toContain("loss stop");
    expect(lines.some((line) => line.includes("disk full"))).toBe(true);
    program.credit(usd(100));
    expect((await maker.round()).halted).toContain("loss stop");

    expect(kept).toHaveLength(1);
  });
});
