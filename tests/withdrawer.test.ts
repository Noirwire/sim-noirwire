import { describe, expect, it } from "vitest";
import { SeededRandom } from "../src/bots/rng.js";
import type { TakerOrder, TakerPlaced } from "../src/bots/taker-order.js";
import { absBigInt, minBigInt } from "../src/engine/money.js";
import {
  type Deposited,
  type WithdrawerChain,
  type WithdrawerCounter,
  type WithdrawerMarket,
  type WithdrawerReading,
  type WalletMade,
  Withdrawer,
  type Withdrawn,
} from "../src/bots/withdrawer.js";

const TICK = 10n;
const START_MARK = 100_000n;
const FEE_BPS = 5n;
const BPS = 10_000n;
const TOP_UP = 500_000_000n;
const NAME = "bot:withdrawer:0";

/**
 * One seat in cross margin with a wallet beside it, that keeps the seat's principal the way the
 * program does: paid in net of taken out, capped at what collateral held before each payment, and,
 * while profit waits, holds back a withdrawal above it.
 */
class FakeWithdrawerChain implements WithdrawerChain {
  mark = START_MARK;
  fundingIndex = 0n;
  collateral = TOP_UP;
  principal = TOP_UP;
  wallet: bigint | null = 0n;
  base = 0n;
  quote = 0n;
  profitWaits = false;
  orders: TakerOrder[] = [];
  withdrawals: bigint[] = [];
  deposits: bigint[] = [];
  topUps = 0;
  /** What every reading is made to show instead of the truth. */
  tamper: ((reading: WithdrawerReading) => WithdrawerReading) | null = null;
  /** Each withdrawal pays the wallet this much less than it took. */
  shortBy = 0n;
  /** The program lets every withdrawal through, the profit wait or not. */
  holdsNothing = false;
  /** The program holds back every withdrawal while profit waits, at or below the principal too. */
  holdsEverything = false;
  /** Why the owner's token account cannot be made; null when asking makes it at once. */
  walletWaits: string | null = null;
  walletsMade = 0;

  async market(): Promise<WithdrawerMarket> {
    return {
      mark: this.mark,
      tick: TICK,
      minSize: 2n,
      minNotional: 1_000_000n,
      fundingIndex: this.fundingIndex,
    };
  }

  async read(): Promise<WithdrawerReading> {
    const reading = {
      collateral: this.collateral,
      base: this.base,
      quote: this.quote,
      wallet: this.wallet,
      profitWaits: this.profitWaits,
    };
    return this.tamper ? this.tamper(reading) : reading;
  }

  async deposit(amount: bigint): Promise<Deposited> {
    this.deposits.push(amount);
    if (this.wallet === null || this.wallet < amount) {
      return { refused: "InsufficientFunds (6022)" };
    }
    this.wallet -= amount;
    this.principal =
      minBigInt(this.principal, this.collateral > 0n ? this.collateral : 0n) + amount;
    this.collateral += amount;
    return { landed: true };
  }

  async makeWallet(): Promise<WalletMade> {
    if (this.walletWaits !== null) return { waits: this.walletWaits };
    this.walletsMade += 1;
    this.wallet = 0n;
    return { made: true };
  }

  async topUp(): Promise<void> {
    this.topUps += 1;
    if (this.collateral >= TOP_UP) return;
    const paid = TOP_UP - this.collateral;
    this.principal = minBigInt(this.principal, this.collateral > 0n ? this.collateral : 0n) + paid;
    this.collateral = TOP_UP;
  }

  async withdraw(amount: bigint): Promise<Withdrawn> {
    this.withdrawals.push(amount);
    if (this.profitWaits && !this.holdsNothing) {
      if (this.holdsEverything || amount > minBigInt(this.principal, this.collateral)) {
        return { refused: "ProfitWaiting (6311)", profitWaiting: true };
      }
    }
    if (amount > this.collateral) {
      return { refused: "InsufficientCollateral (6020)", profitWaiting: false };
    }
    const left = minBigInt(this.principal, this.collateral) - amount;
    this.principal = left > 0n ? left : 0n;
    this.collateral -= amount;
    this.wallet = (this.wallet ?? 0n) + amount - this.shortBy;
    return { landed: true };
  }

  async place(order: TakerOrder): Promise<TakerPlaced> {
    this.orders.push(order);
    const most = order.reduceOnly ? absBigInt(this.base) : order.size;
    const filled = most < order.size ? most : order.size;
    if (filled === 0n) return { filled: 0n, notional: 0n, fee: 0n, cut: false };
    const notional = filled * this.mark;
    const fee = (notional * FEE_BPS) / BPS;
    const buying = order.side === "buy";
    this.base += buying ? filled : -filled;
    this.quote += buying ? -notional : notional;
    this.collateral -= fee;
    if (this.base === 0n) {
      this.collateral += this.quote;
      this.quote = 0n;
    }
    return { filled, notional, fee, cut: false };
  }
}

const withdrawerOn = (chain: FakeWithdrawerChain, seed = 7) => {
  const counts: Record<WithdrawerCounter, number> = {
    deposited: 0,
    traded: 0,
    withdrawn: 0,
    profitWaitRefused: 0,
    profitWaitPassed: 0,
    invariantFailures: 0,
  };
  const lines: string[] = [];
  const withdrawer = new Withdrawer(chain, {
    name: NAME,
    random: new SeededRandom(seed),
    count: (counter, by) => (counts[counter] += by),
    report: (line) => lines.push(line),
  });
  return { withdrawer, counts, lines };
};

const run = async (
  withdrawer: Withdrawer,
  chain: FakeWithdrawerChain,
  rounds: number,
  between: (round: number) => void = () => {},
): Promise<void> => {
  const random = new SeededRandom(3);
  for (let round = 0; round < rounds; round += 1) {
    await withdrawer.tick();
    chain.mark = START_MARK + BigInt(random.nextInt(-60, 60)) * TICK;
    between(round);
  }
};

/** Profit waits for a stretch of rounds once the principal is known, then lets go. */
const waitsAtTimes = (chain: FakeWithdrawerChain) => (round: number) => {
  chain.profitWaits = round >= 20 && round % 30 < 18;
};

const failuresIn = (lines: string[]): string =>
  lines.filter((line) => line.startsWith(`INVARIANT FAILED ${NAME}:`)).join("\n");

describe("the withdrawer's cycle", () => {
  it("trades a little, withdraws part of its collateral, then all of it, and deposits it back", async () => {
    const chain = new FakeWithdrawerChain();
    const { withdrawer, counts, lines } = withdrawerOn(chain);

    await run(withdrawer, chain, 14);

    expect(lines).toEqual([]);
    expect(chain.orders.some((order) => !order.reduceOnly)).toBe(true);
    expect(chain.orders.some((order) => order.reduceOnly)).toBe(true);
    expect(chain.withdrawals.length).toBeGreaterThanOrEqual(2);
    expect(chain.deposits.length).toBeGreaterThan(0);
    expect(counts.withdrawn).toBeGreaterThanOrEqual(2);
    expect(counts.deposited).toBeGreaterThan(0);
  });

  it("asks above its principal while profit waits, and is refused, then at it, and lands", async () => {
    const chain = new FakeWithdrawerChain();
    const { withdrawer, counts, lines } = withdrawerOn(chain);

    await run(withdrawer, chain, 120, waitsAtTimes(chain));

    expect(lines).toEqual([]);
    expect(counts.profitWaitRefused).toBeGreaterThan(0);
    expect(counts.profitWaitPassed).toBeGreaterThan(0);
  });

  it("neither checks nor counts a withdrawal against the profit wait while it cannot tell whether it waits", async () => {
    const chain = new FakeWithdrawerChain();
    chain.tamper = (reading) => ({ ...reading, profitWaits: null });
    const { withdrawer, counts, lines } = withdrawerOn(chain);

    await run(withdrawer, chain, 120, waitsAtTimes(chain));

    expect(failuresIn(lines)).toBe("");
    expect(counts.withdrawn).toBeGreaterThan(0);
    expect(counts.profitWaitRefused).toBe(0);
    expect(counts.profitWaitPassed).toBe(0);
  });

  it("tops up from the faucet when its wallet and its collateral run low", async () => {
    const chain = new FakeWithdrawerChain();
    chain.collateral = 0n;
    chain.principal = 0n;
    const { withdrawer, lines } = withdrawerOn(chain);

    await run(withdrawer, chain, 3);

    expect(chain.topUps).toBeGreaterThan(0);
    expect(lines).toEqual([]);
  });

  it("makes the owner's token account when it has none to withdraw to, then goes on with its cycle", async () => {
    const chain = new FakeWithdrawerChain();
    chain.wallet = null;
    const { withdrawer, lines } = withdrawerOn(chain);

    await run(withdrawer, chain, 14);

    expect(chain.walletsMade).toBe(1);
    expect(chain.withdrawals.length).toBeGreaterThan(0);
    expect(lines).toEqual([]);
  });

  it("waits, saying once why, while the owner's token account cannot be made", async () => {
    const chain = new FakeWithdrawerChain();
    chain.wallet = null;
    chain.walletWaits = "the custody is sealed";
    const { withdrawer, lines } = withdrawerOn(chain);

    await run(withdrawer, chain, 4);

    expect(chain.withdrawals).toEqual([]);
    expect(chain.orders).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("no token account");
    expect(lines[0]).toContain("the custody is sealed");
  });
});

describe("the withdrawer over many rounds", () => {
  it("deposits, trades, withdraws and meets the profit wait, and finds no failure on a faithful chain", async () => {
    const chain = new FakeWithdrawerChain();
    const { withdrawer, counts, lines } = withdrawerOn(chain, 13);
    const random = new SeededRandom(8);

    await run(withdrawer, chain, 600, (round) => {
      waitsAtTimes(chain)(round);
      if (round % 11 === 0) chain.fundingIndex += BigInt(random.nextInt(1, 40));
    });

    expect(lines).toEqual([]);
    expect(counts.invariantFailures).toBe(0);
    for (const counter of [
      "deposited",
      "traded",
      "withdrawn",
      "profitWaitRefused",
      "profitWaitPassed",
    ] as const) {
      expect(counts[counter]).toBeGreaterThan(0);
    }
  });
});

describe("the withdrawer's invariants", () => {
  it("catches a withdrawal that lands less than was asked", async () => {
    const chain = new FakeWithdrawerChain();
    chain.shortBy = 1n;
    const { withdrawer, counts, lines } = withdrawerOn(chain);

    await run(withdrawer, chain, 8);

    expect(counts.invariantFailures).toBeGreaterThan(0);
    expect(failuresIn(lines)).toContain("reached the wallet");
  });

  it("catches collateral read back other than its model", async () => {
    const chain = new FakeWithdrawerChain();
    const { withdrawer, lines } = withdrawerOn(chain);
    await run(withdrawer, chain, 2);
    chain.tamper = (reading) => ({ ...reading, collateral: reading.collateral + 5n });

    await withdrawer.tick();

    expect(failuresIn(lines)).toContain("collateral");
  });

  it("catches a withdrawal above the principal that lands while profit waits", async () => {
    const chain = new FakeWithdrawerChain();
    chain.holdsNothing = true;
    const { withdrawer, counts, lines } = withdrawerOn(chain);

    await run(withdrawer, chain, 120, waitsAtTimes(chain));

    expect(counts.profitWaitRefused).toBe(0);
    expect(failuresIn(lines)).toContain("landed while profit waits");
  });

  it("catches a withdrawal at the principal that the profit wait holds back", async () => {
    const chain = new FakeWithdrawerChain();
    chain.holdsEverything = true;
    const { withdrawer, lines } = withdrawerOn(chain);

    await run(withdrawer, chain, 120, waitsAtTimes(chain));

    expect(failuresIn(lines)).toContain("held back by the profit wait");
  });
});
