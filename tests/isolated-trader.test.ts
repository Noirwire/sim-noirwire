import { describe, expect, it } from "vitest";
import {
  type BucketMoved,
  type IsolatedChain,
  type IsolatedCounter,
  type IsolatedMarket,
  type IsolatedSeat,
  IsolatedTrader,
  type ModeSwitched,
} from "../src/bots/isolated-trader.js";
import { SeededRandom } from "../src/bots/rng.js";
import type { TakerOrder, TakerPlaced } from "../src/bots/taker-order.js";

const TICK = 10n;
const START_MARK = 100_000n;
const IM_BPS = 1_000;
const FEE_BPS = 5n;
const BPS = 10_000n;
const NAME = "bot:isolated:0";

const absolute = (value: bigint): bigint => (value < 0n ? -value : value);
const floorDiv = (a: bigint, b: bigint): bigint =>
  a / b - (a % b !== 0n && a < 0n !== b < 0n ? 1n : 0n);

/**
 * One market of one seat that keeps isolated margin the way the program does: the bucket takes the
 * taker fee and the realized flow, gives its cash back to collateral when the position goes flat,
 * and lets a move out take no more than keeps the bucket's initial margin.
 */
class FakeIsolatedChain implements IsolatedChain {
  mark = START_MARK;
  fundingIndex = 0n;
  isolatedOpen = true;
  collateral = 2_000_000_000n;
  isolated = false;
  cash = 0n;
  base = 0n;
  quote = 0n;
  checkpoint = 0n;
  orders: TakerOrder[] = [];
  moves: bigint[] = [];
  modes: boolean[] = [];
  /** What every seat reading is made to show instead of the truth. */
  tamper: ((seat: IsolatedSeat) => IsolatedSeat) | null = null;
  /** A move out above what the program allows lands all the same. */
  overdrawLands = false;

  async market(): Promise<IsolatedMarket> {
    return {
      mark: this.mark,
      tick: TICK,
      minSize: 2n,
      minNotional: 1_000_000n,
      imBps: IM_BPS,
      fundingIndex: this.fundingIndex,
      isolatedOpen: this.isolatedOpen,
    };
  }

  removable(): bigint {
    if (this.cash <= 0n) return 0n;
    const lots = absolute(this.base);
    if (lots === 0n) return this.cash;
    const equity = this.cash + this.base * this.mark + this.quote;
    const room = floorDiv(BPS * equity - lots * this.mark * BigInt(IM_BPS), BPS);
    if (room <= 0n) return 0n;
    return room < this.cash ? room : this.cash;
  }

  async seat(): Promise<IsolatedSeat> {
    const seat = {
      collateral: this.collateral,
      base: this.base,
      quote: this.quote,
      isolated: this.isolated,
      bucket: this.isolated ? this.cash : 0n,
      removable: this.isolated ? this.removable() : 0n,
    };
    return this.tamper ? this.tamper(seat) : seat;
  }

  /** What the position owes since its last settle, paid out of the bucket or collateral. */
  private settleFunding(): void {
    const owed = this.base * (this.fundingIndex - this.checkpoint);
    if (this.isolated) this.cash -= owed;
    else this.collateral -= owed;
    this.checkpoint = this.fundingIndex;
  }

  async setMode(isolated: boolean): Promise<ModeSwitched> {
    this.modes.push(isolated);
    if (this.base !== 0n) return { refused: "MarginModeLocked (6235)" };
    if (!isolated) {
      if (this.cash < 0n) return { refused: "IsolatedDebtOutstanding (6238)" };
      this.collateral += this.cash;
      this.cash = 0n;
    }
    this.isolated = isolated;
    return { switched: true };
  }

  async move(amount: bigint): Promise<BucketMoved> {
    this.moves.push(amount);
    if (!this.isolated) return { refused: "NotIsolated (6239)", bucketShort: false };
    if (amount > 0n) {
      if (this.collateral < amount) {
        return { refused: "InsufficientCollateral (6020)", bucketShort: false };
      }
      this.collateral -= amount;
      this.cash += amount;
      return { cash: this.cash };
    }
    this.settleFunding();
    const out = -amount;
    if (out > this.removable() && !this.overdrawLands) {
      return { refused: "IsolatedBucketShort (6237)", bucketShort: true };
    }
    this.cash -= out;
    this.collateral += out;
    return { cash: this.cash };
  }

  async place(order: TakerOrder): Promise<TakerPlaced> {
    this.orders.push(order);
    this.settleFunding();
    const most = order.reduceOnly ? absolute(this.base) : order.size;
    const filled = most < order.size ? most : order.size;
    if (filled === 0n) return { filled: 0n, notional: 0n, fee: 0n, cut: false };
    const notional = filled * this.mark;
    const fee = (notional * FEE_BPS) / BPS;
    const buying = order.side === "buy";
    this.base += buying ? filled : -filled;
    this.quote += buying ? -notional : notional;
    if (this.isolated) this.cash -= fee;
    else this.collateral -= fee;
    if (this.base === 0n) {
      const realized = this.quote;
      this.quote = 0n;
      if (!this.isolated) {
        this.collateral += realized;
      } else {
        this.cash += realized;
        if (this.cash > 0n) {
          this.collateral += this.cash;
          this.cash = 0n;
        }
      }
    }
    return { filled, notional, fee, cut: false };
  }
}

const traderOn = (chain: FakeIsolatedChain, seed = 7) => {
  const counts: Record<IsolatedCounter, number> = {
    switched: 0,
    movedIn: 0,
    movedOut: 0,
    overdrawRefused: 0,
    traded: 0,
    reconciled: 0,
    invariantFailures: 0,
  };
  const lines: string[] = [];
  const trader = new IsolatedTrader(chain, {
    name: NAME,
    random: new SeededRandom(seed),
    count: (counter, by) => (counts[counter] += by),
    report: (line) => lines.push(line),
  });
  return { trader, counts, lines };
};

const run = async (
  trader: IsolatedTrader,
  chain: FakeIsolatedChain,
  rounds: number,
  seed = 3,
): Promise<void> => {
  const random = new SeededRandom(seed);
  for (let round = 0; round < rounds; round += 1) {
    await trader.tick();
    chain.mark = START_MARK + BigInt(random.nextInt(-60, 60)) * TICK;
  }
};

const failuresIn = (lines: string[]): string[] =>
  lines.filter((line) => line.startsWith(`INVARIANT FAILED ${NAME}:`));

describe("the isolated trader's cycle", () => {
  it("starts clean: closes a position a previous run left and takes the market back to cross", async () => {
    const chain = new FakeIsolatedChain();
    chain.isolated = true;
    chain.cash = 400_000n;
    chain.collateral -= 400_000n;
    chain.base = 13n;
    chain.quote = -13n * START_MARK;
    const { trader, lines } = traderOn(chain);

    await trader.tick();
    await trader.tick();

    expect(chain.orders[0]).toMatchObject({ side: "sell", size: 13n, reduceOnly: true });
    expect(chain.base).toBe(0n);
    expect(chain.isolated).toBe(false);
    expect(lines).toEqual([]);
  });

  it("switches to isolated, funds the bucket, then trades on it", async () => {
    const chain = new FakeIsolatedChain();
    const { trader, counts } = traderOn(chain);

    for (let round = 0; round < 4; round += 1) await trader.tick();

    expect(chain.modes).toEqual([true]);
    expect(chain.moves[0]).toBeGreaterThan(0n);
    expect(chain.orders).toHaveLength(1);
    expect(chain.orders[0]!.reduceOnly).toBe(false);
    expect(chain.base).not.toBe(0n);
    expect(counts.traded).toBe(1);
  });

  it("asks to take out more than the program allows before it takes out what it does", async () => {
    const chain = new FakeIsolatedChain();
    const { trader, counts } = traderOn(chain, 11);

    await run(trader, chain, 120);

    const outs = chain.moves.filter((amount) => amount < 0n);
    expect(outs.length).toBeGreaterThan(0);
    expect(counts.overdrawRefused).toBeGreaterThan(0);
    expect(counts.movedOut).toBeGreaterThan(0);
  });

  it("waits, saying so once, while the exchange keeps isolated margin closed", async () => {
    const chain = new FakeIsolatedChain();
    chain.isolatedOpen = false;
    const { trader, lines } = traderOn(chain);

    for (let round = 0; round < 3; round += 1) await trader.tick();

    expect(chain.modes).toEqual([]);
    expect(chain.orders).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("isolated margin");
  });
});

describe("the isolated trader over many rounds", () => {
  it("switches, moves money both ways, trades and reconciles, and finds no failure on a faithful chain", async () => {
    const chain = new FakeIsolatedChain();
    const { trader, counts, lines } = traderOn(chain, 5);

    await run(trader, chain, 600);

    expect(lines).toEqual([]);
    expect(counts.invariantFailures).toBe(0);
    for (const counter of [
      "switched",
      "movedIn",
      "movedOut",
      "overdrawRefused",
      "traded",
      "reconciled",
    ] as const) {
      expect(counts[counter]).toBeGreaterThan(0);
    }
  });

  it("does not take a funding payment for a broken bucket", async () => {
    const chain = new FakeIsolatedChain();
    const { trader, counts, lines } = traderOn(chain, 9);
    const random = new SeededRandom(4);

    for (let round = 0; round < 400; round += 1) {
      await trader.tick();
      chain.mark = START_MARK + BigInt(random.nextInt(-60, 60)) * TICK;
      if (round % 7 === 0) chain.fundingIndex += BigInt(random.nextInt(1, 40));
    }

    expect(lines).toEqual([]);
    expect(counts.reconciled).toBeGreaterThan(0);
  });
});

describe("the isolated trader's invariants", () => {
  it("catches a bucket read back other than its model", async () => {
    const chain = new FakeIsolatedChain();
    const { trader, counts, lines } = traderOn(chain);
    await run(trader, chain, 3);
    chain.tamper = (seat) => (seat.isolated ? { ...seat, bucket: seat.bucket + 7n } : seat);

    await run(trader, chain, 2);

    expect(counts.invariantFailures).toBeGreaterThan(0);
    expect(failuresIn(lines).join("\n")).toContain("the bucket reads");
  });

  it("catches a market read in the other margin mode than it was left in", async () => {
    const chain = new FakeIsolatedChain();
    const { trader, lines } = traderOn(chain);
    await run(trader, chain, 2);
    chain.tamper = (seat) => ({ ...seat, isolated: !seat.isolated });

    await trader.tick();

    expect(failuresIn(lines).join("\n")).toContain("reads as cross margin");
  });

  it("catches a move out above what the program allows that lands", async () => {
    const chain = new FakeIsolatedChain();
    chain.overdrawLands = true;
    const { trader, counts, lines } = traderOn(chain, 11);

    await run(trader, chain, 120);

    expect(counts.overdrawRefused).toBe(0);
    expect(failuresIn(lines).join("\n")).toContain("above the");
  });

  it("catches collateral that does not reconcile with the deposits, the fees and the fills", async () => {
    const chain = new FakeIsolatedChain();
    const { trader, lines } = traderOn(chain);
    await run(trader, chain, 2);
    chain.tamper = (seat) => ({ ...seat, collateral: seat.collateral - 3n });

    await trader.tick();

    expect(failuresIn(lines).join("\n")).toContain("come to");
  });
});
