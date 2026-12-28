import { beforeAll, describe, expect, it } from "vitest";
import {
  EXIT_LIMIT,
  type ExitListing,
  type ExitOrder,
  type ExitReplaced,
  type ListedExit,
} from "../src/bots/exit-book.js";
import {
  type ExitChain,
  type ExitCounter,
  ExitTrader,
  type ExitTraderOrder,
  type ExitTraderPlaced,
} from "../src/bots/exit-trader.js";
import { SeededRandom } from "../src/bots/rng.js";
import type { TakerMarket } from "../src/bots/taker-order.js";
import { absBigInt } from "../src/engine/money.js";
import { ORDER_FOLLOW_UPS } from "../src/engine/venue-orders.js";

const TICK = 10n;
const START_MARK = 100_000n;
const BPS = 10_000n;

/** A seat on one market that keeps its exits the way the program does, and fires them when told the mark. */
class FakeExitChain implements ExitChain {
  mark = START_MARK;
  position = 0n;
  exits = new Map<bigint, ListedExit>();
  orders: ExitTraderOrder[] = [];
  cancelledAll = 0;
  /** How much each try of an order fills, at most; the program cuts the try there. */
  fillsAtMost: bigint | null = null;
  /** What every listing is made to show instead of the truth. */
  tamper: ((listing: ExitListing) => ExitListing) | null = null;
  private nextHandle = 1n;

  async market(): Promise<TakerMarket> {
    return { mark: this.mark, tick: TICK, minSize: 2n, minNotional: 1_000_000n };
  }

  async place(order: ExitTraderOrder): Promise<ExitTraderPlaced> {
    this.orders.push(order);
    const most = order.reduceOnly ? absBigInt(this.position) : order.size;
    const room = this.fillsAtMost !== null && this.fillsAtMost < most ? this.fillsAtMost : most;
    const filled = room < order.size ? room : order.size;
    this.position += order.side === "buy" ? filled : -filled;
    const exits = order.exits.map((exit) => {
      const share = exit.whole ? BPS : BigInt(exit.shareBps ?? 0);
      if ((filled * share) / BPS === 0n) return { handle: null };
      const handle = this.nextHandle;
      this.nextHandle += 1n;
      this.exits.set(handle, {
        handle,
        kind: exit.kind,
        trigger: exit.trigger,
        shareBps: Number(share),
        whole: false,
        parentDone: true,
        lots: 0,
        executed: 0,
        cum: Number(filled),
      });
      return { handle };
    });
    return { filled, cut: filled < order.size, exits };
  }

  async list(): Promise<ExitListing> {
    const listing = { exits: [...this.exits.values()], position: this.position };
    return this.tamper ? this.tamper(listing) : listing;
  }

  async replace(handle: bigint, exit: ExitOrder): Promise<ExitReplaced> {
    if (!this.exits.has(handle)) return { refused: "ExitNotFound (205)" };
    this.exits.delete(handle);
    const next = this.nextHandle;
    this.nextHandle += 1n;
    this.exits.set(next, {
      handle: next,
      kind: exit.kind,
      trigger: exit.trigger,
      shareBps: 0,
      whole: exit.whole,
      parentDone: true,
      lots: exit.lots ?? 0,
      executed: 0,
      cum: 0,
    });
    return { handle: next };
  }

  async cancel(handle: bigint): Promise<boolean> {
    return this.exits.delete(handle);
  }

  async cancelAll(): Promise<number> {
    const went = this.exits.size;
    this.exits.clear();
    this.cancelledAll += 1;
    return went;
  }

  /** Fires every exit the mark has reached, as the keeper does, closing what each may. */
  fire(): void {
    for (const exit of [...this.exits.values()]) {
      if (this.position === 0n) break;
      const long = this.position > 0n;
      const reached =
        (exit.kind === "takeProfit") === long
          ? this.mark >= exit.trigger
          : this.mark <= exit.trigger;
      if (!reached) continue;
      const entitled = exit.whole
        ? absBigInt(this.position)
        : exit.shareBps > 0
          ? BigInt(Math.floor((exit.cum * exit.shareBps) / 10_000) - exit.executed)
          : BigInt(exit.lots - exit.executed);
      const closed = entitled < absBigInt(this.position) ? entitled : absBigInt(this.position);
      this.position += long ? -closed : closed;
      this.exits.delete(exit.handle);
    }
    if (this.position === 0n) this.exits.clear();
  }
}

const traderOn = (chain: FakeExitChain, seed = 7) => {
  const counts: Record<ExitCounter, number> = {
    set: 0,
    replaced: 0,
    cancelled: 0,
    fired: 0,
    listed: 0,
    invariantFailures: 0,
  };
  const lines: string[] = [];
  const trader = new ExitTrader(chain, {
    name: "bot:exits:0",
    random: new SeededRandom(seed),
    count: (counter, by) => (counts[counter] += by),
    report: (line) => lines.push(line),
  });
  return { trader, counts, lines };
};

/** The orders that opened a position: the ones that carried exits. */
const openings = (chain: FakeExitChain): ExitTraderOrder[] =>
  chain.orders.filter((order) => order.exits.length > 0);

/** What each of forty seeded traders sent on its second round from flat: the orders that carried exits. */
const openingsOfSeeds = async (): Promise<ExitTraderOrder[][]> => {
  const seeded: ExitTraderOrder[][] = [];
  for (let seed = 1; seed <= 40; seed += 1) {
    const chain = new FakeExitChain();
    const { trader } = traderOn(chain, seed);
    await trader.tick();
    await trader.tick();
    seeded.push(openings(chain));
  }
  return seeded;
};

describe("the exit trader's orders", () => {
  let seeded: ExitTraderOrder[][];

  beforeAll(async () => {
    seeded = await openingsOfSeeds();
  });

  it("starts clean: takes back every exit and closes the position a previous run left", async () => {
    const chain = new FakeExitChain();
    chain.position = -40n;
    chain.exits.set(90n, {
      handle: 90n,
      kind: "stopLoss",
      trigger: 101_000n,
      shareBps: 0,
      whole: true,
      parentDone: true,
      lots: 0,
      executed: 0,
      cum: 0,
    });
    const { trader, counts } = traderOn(chain);

    await trader.tick();

    expect(chain.cancelledAll).toBe(1);
    expect(chain.orders).toEqual([
      { side: "buy", price: expect.any(BigInt), size: 40n, reduceOnly: true, exits: [] },
    ]);
    expect(chain.position).toBe(0n);
    expect(counts.invariantFailures).toBe(0);
  });

  it("opens from flat with one to eight exits, on tick, on the side each belongs, within the whole", async () => {
    for (const [order] of seeded) {
      expect(order).toBeDefined();
      const { exits, side, size } = order!;
      expect(exits.length).toBeGreaterThanOrEqual(1);
      expect(exits.length).toBeLessThanOrEqual(EXIT_LIMIT);
      const long = side === "buy";
      const takeProfitShares = exits
        .filter((exit) => exit.kind === "takeProfit")
        .reduce((sum, exit) => sum + (exit.whole ? 10_000 : exit.shareBps!), 0);
      expect(takeProfitShares).toBeLessThanOrEqual(10_000);
      for (const exit of exits) {
        expect(exit.trigger % TICK).toBe(0n);
        const above = (exit.kind === "takeProfit") === long;
        expect(above ? exit.trigger > START_MARK : exit.trigger < START_MARK).toBe(true);
        expect(absBigInt(exit.trigger - START_MARK) * BPS).toBeLessThanOrEqual(
          START_MARK * 1_000n + TICK * BPS,
        );
        const closes = exit.whole ? size : (size * BigInt(exit.shareBps!)) / BPS;
        expect(closes * exit.trigger).toBeGreaterThanOrEqual(1_000_000n);
        expect(closes).toBeGreaterThanOrEqual(2n);
      }
    }
  });

  it("mixes take profits and stop losses, shares and wholes, near triggers and far ones", async () => {
    const all: ExitOrder[] = seeded.flat().flatMap((order) => order.exits);
    const near = (exit: ExitOrder) =>
      absBigInt(exit.trigger - START_MARK) * BPS <= START_MARK * 40n;

    expect(all.some((exit) => exit.kind === "takeProfit")).toBe(true);
    expect(all.some((exit) => exit.kind === "stopLoss")).toBe(true);
    expect(all.some((exit) => exit.whole)).toBe(true);
    expect(all.some((exit) => !exit.whole)).toBe(true);
    expect(all.some(near)).toBe(true);
    expect(all.some((exit) => !near(exit))).toBe(true);
  });

  it("sends the rest of an order cut at a limit as follow-ups that carry no exits", async () => {
    const chain = new FakeExitChain();
    const { trader } = traderOn(chain);
    await trader.tick();
    chain.fillsAtMost = 3n;

    await trader.tick();

    const [opening, ...rest] = chain.orders;
    expect(opening!.exits.length).toBeGreaterThan(0);
    expect(rest.length).toBeGreaterThan(0);
    expect(rest.length).toBeLessThanOrEqual(ORDER_FOLLOW_UPS);
    expect(rest.every((order) => order.exits.length === 0 && !order.reduceOnly)).toBe(true);
    expect(rest[0]!.size).toBe(opening!.size - 3n);
    expect(absBigInt(chain.position)).toBe(3n * BigInt(1 + rest.length));
  });
});

describe("the exit trader over many rounds", () => {
  it("sets, replaces, cancels, fires and lists exits, and finds no failure on a faithful chain", async () => {
    const chain = new FakeExitChain();
    const { trader, counts, lines } = traderOn(chain, 11);
    const random = new SeededRandom(3);

    for (let round = 0; round < 400; round += 1) {
      await trader.tick();
      chain.mark = START_MARK + BigInt(random.nextInt(-60, 60)) * TICK;
      chain.fire();
    }

    expect(lines).toEqual([]);
    expect(counts.invariantFailures).toBe(0);
    for (const counter of ["set", "replaced", "cancelled", "fired", "listed"] as const) {
      expect(counts[counter], counter).toBeGreaterThan(0);
    }
  });

  it("reads its exits back after every action", async () => {
    const chain = new FakeExitChain();
    let listings = 0;
    const list = chain.list.bind(chain);
    chain.list = () => {
      listings += 1;
      return list();
    };
    const { trader, counts } = traderOn(chain, 5);

    for (let round = 0; round < 30; round += 1) await trader.tick();

    expect(listings).toBe(counts.listed);
    expect(listings).toBeGreaterThanOrEqual(30);
  });
});

describe("an invariant failure the exit trader meets", () => {
  /** A trader past its start, holding a position with at least two exits. */
  const holding = async () => {
    for (let seed = 1; ; seed += 1) {
      const chain = new FakeExitChain();
      const setUp = traderOn(chain, seed);
      await setUp.trader.tick();
      await setUp.trader.tick();
      if (chain.exits.size >= 2 && chain.position !== 0n) return { chain, ...setUp };
    }
  };

  it("names an exit the program lost loudly and counts it", async () => {
    const { chain, trader, counts, lines } = await holding();
    const lost = [...chain.exits.keys()][0]!;
    chain.exits.delete(lost);

    await trader.tick();

    expect(counts.invariantFailures).toBe(1);
    expect(lines).toEqual([
      expect.stringMatching(new RegExp(`^INVARIANT .*exit ${lost} .*missing`)),
    ]);
  });

  it("names an exit it never set", async () => {
    const { chain, trader, counts, lines } = await holding();
    const [some] = chain.exits.values();
    chain.tamper = (listing) => ({
      ...listing,
      exits: [...listing.exits, { ...some!, handle: 999n }],
    });

    await trader.tick();

    expect(counts.invariantFailures).toBe(1);
    expect(lines.join("\n")).toMatch(/^INVARIANT .*exit 999 .*extra/);
  });

  it("names more exits listed than a position may carry", async () => {
    const { chain, trader, counts, lines } = await holding();
    const [some] = chain.exits.values();
    const strangers = Array.from({ length: EXIT_LIMIT + 1 }, (_, at) => ({
      ...some!,
      handle: 500n + BigInt(at),
    }));
    chain.tamper = (listing) => ({ ...listing, exits: strangers });

    await trader.tick();

    expect(counts.invariantFailures).toBeGreaterThan(EXIT_LIMIT);
    expect(lines.some((line) => /^INVARIANT .*9 exits listed/.test(line))).toBe(true);
  });
});
