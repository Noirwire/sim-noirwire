import { absBigInt, maxBigInt, minBigInt } from "../engine/money.js";
import { placeWithFollowUps } from "../engine/venue-orders.js";
import type { SeededRandom } from "./rng.js";
import {
  type TakerMarket,
  type TakerOrder,
  type TakerPlaced,
  flowOf,
  smallOrderSize,
  worstPrice,
} from "./taker-order.js";

export interface WithdrawerMarket extends TakerMarket {
  fundingIndex: bigint;
}

/** The seat and the owner's wallet beside it, as they read back. */
export interface WithdrawerReading {
  collateral: bigint;
  /** Lots on the withdrawer's market, positive long. */
  base: bigint;
  quote: bigint;
  /** What the owner's token account holds; null while it has none, so a withdrawal has nowhere to land. */
  wallet: bigint | null;
  /** The profit wait holds withdrawals back now, and still will when a call sent now runs. */
  profitWaits: boolean;
}

export type Deposited = { landed: true } | { refused: string };
export type Withdrawn = { landed: true } | { refused: string; profitWaiting: boolean };

/** One seat and its owner's wallet, as the withdrawer reaches them. A call that never ran throws. */
export interface WithdrawerChain {
  market(): Promise<WithdrawerMarket>;
  read(): Promise<WithdrawerReading>;
  /** Pays `amount` from the wallet into collateral, naming the seat's principal. */
  deposit(amount: bigint): Promise<Deposited>;
  /** Tops collateral up from the faucet. */
  topUp(): Promise<void>;
  /** Pays `amount` of collateral out to the wallet, naming the seat's principal. */
  withdraw(amount: bigint): Promise<Withdrawn>;
  place(order: TakerOrder): Promise<TakerPlaced>;
}

export type WithdrawerCounter =
  | "deposited"
  | "traded"
  | "withdrawn"
  | "profitWaitRefused"
  | "profitWaitPassed"
  | "invariantFailures";

interface WithdrawerOptions {
  name: string;
  random: SeededRandom;
  count(counter: WithdrawerCounter, by: number): void;
  /** One line worth a look: each invariant failure, and each call the program refused. */
  report(line: string): void;
}

type Step = "deposit" | "open" | "close" | "withdrawPart" | "probe" | "withdrawAll";

/** What the profit wait does to a withdrawal: holds it back, lets it through, or the trader cannot tell. */
type Expected = "held" | "passes" | "either";

const PART_PERCENT = { least: 20, most: 60 };

/** The seat's principal after a deposit of `amount` onto collateral that held `before`, as the program writes it; null while unknown. */
const principalAfterDeposit = (
  principal: bigint | null,
  before: bigint,
  amount: bigint,
): bigint | null => {
  const held = maxBigInt(before, 0n);
  if (principal === null) return held === 0n ? amount : null;
  return minBigInt(principal, held) + amount;
};

/** The seat's principal after a withdrawal of `amount` from collateral that held `before`, never below zero; null while unknown. */
const principalAfterWithdrawal = (
  principal: bigint | null,
  before: bigint,
  amount: bigint,
): bigint | null => {
  const held = maxBigInt(before, 0n);
  if (principal === null) return amount >= held ? 0n : null;
  return maxBigInt(minBigInt(principal, held) - amount, 0n);
};

/**
 * Exercises withdrawals on the next layout from one seat: it deposits from its wallet, trades a
 * little, withdraws part of its collateral and then all of it, and keeps the seat's principal the
 * way the program does. While profit waits it asks for one atom above what it paid in, which the
 * program must hold back, then for exactly what it paid in, which must land. Every withdrawal that
 * lands is checked for what reached the wallet and what left collateral, and every reading for the
 * balances its model holds.
 */
export class Withdrawer {
  private step: Step = "deposit";
  /** What collateral and the position's quote come to; null while it cannot be known. */
  private ledger: bigint | null = null;
  private wallet: bigint | null = null;
  /** Paid in net of taken out, as the program keeps it; null until a payment makes it known. */
  private principal: bigint | null = null;
  private fundingAt: bigint | null = null;
  private fundingMoved = false;
  private started = false;
  /** False after a round that failed: what the program holds is then unknown, and is read again without a check. */
  private inStep = false;
  private walletNoted = false;

  constructor(
    private readonly chain: WithdrawerChain,
    private readonly options: WithdrawerOptions,
  ) {}

  /** One round: the seat and the wallet read back and checked, then one step of the cycle. */
  async tick(): Promise<void> {
    try {
      const reading = await this.chain.read();
      if (reading.wallet === null) return this.waitForWallet();
      this.walletNoted = false;
      const market = await this.chain.market();
      if (!this.started) {
        await this.startClean(market, reading);
        this.started = true;
        return;
      }
      if (this.inStep) this.check(reading, market);
      else this.adopt(reading);
      this.inStep = true;
      await this.act(market, reading);
    } catch (error) {
      this.inStep = false;
      throw error;
    }
  }

  private waitForWallet(): void {
    if (this.walletNoted) return;
    this.walletNoted = true;
    this.options.report(
      `${this.options.name}: the owner has no token account for the collateral in the rollup, so a withdrawal has nowhere to land: the withdrawer waits for one`,
    );
  }

  private async act(market: WithdrawerMarket, reading: WithdrawerReading): Promise<void> {
    switch (this.step) {
      case "deposit":
        this.step = "open";
        return this.deposit(market, reading);
      case "open":
        this.step = "close";
        return this.open(market);
      case "close":
        if (reading.base !== 0n) return this.close(market, reading.base);
        this.step = "withdrawPart";
        return this.withdrawPart(reading);
      case "withdrawPart":
        return this.withdrawPart(reading);
      case "probe":
        return this.probe(reading);
      case "withdrawAll":
        return this.withdrawAll(reading);
    }
  }

  private async startClean(market: WithdrawerMarket, reading: WithdrawerReading): Promise<void> {
    if (reading.base !== 0n) await this.closeLots(market, reading.base);
    this.adopt(await this.chain.read());
    this.step = "deposit";
    this.inStep = true;
  }

  private adopt(reading: WithdrawerReading): void {
    this.wallet = reading.wallet;
    const total = reading.collateral + reading.quote;
    this.ledger = reading.base === 0n || this.ledger !== null ? total : null;
    if (reading.base === 0n) {
      this.fundingAt = null;
      this.fundingMoved = false;
    }
  }

  private check(reading: WithdrawerReading, market: WithdrawerMarket): void {
    const failures: string[] = [];
    if (this.fundingAt !== null && market.fundingIndex !== this.fundingAt) {
      this.fundingMoved = true;
    }
    const total = reading.collateral + reading.quote;
    if (!this.fundingMoved && this.ledger !== null && total !== this.ledger) {
      failures.push(
        `collateral and the position's quote read ${total}, and the model holds ${this.ledger}`,
      );
    }
    if (this.wallet !== null && reading.wallet !== this.wallet) {
      failures.push(`the wallet holds ${reading.wallet}, and the model ${this.wallet}`);
    }
    if (this.fundingMoved) this.ledger = null;
    this.fail(failures);
    this.adopt(reading);
  }

  private fail(failures: string[]): void {
    this.options.count("invariantFailures", failures.length);
    for (const failure of failures) {
      this.options.report(`INVARIANT FAILED ${this.options.name}: ${failure}`);
    }
  }

  private refused(what: string, why: string): void {
    this.options.report(`${this.options.name}: the program refused to ${what}: ${why}`);
  }

  /** Pays the wallet back in, or tops up from the faucet when the two together no longer cover a small order. */
  private async deposit(market: WithdrawerMarket, reading: WithdrawerReading): Promise<void> {
    const wallet = reading.wallet ?? 0n;
    if (reading.collateral + wallet < smallOrderSize(market) * market.mark) {
      return this.topUp(reading);
    }
    if (wallet < 1n) return;
    const deposited = await this.chain.deposit(wallet);
    if ("refused" in deposited) return this.refused(`deposit ${wallet}`, deposited.refused);
    this.principal = principalAfterDeposit(this.principal, reading.collateral, wallet);
    if (this.ledger !== null) this.ledger += wallet;
    if (this.wallet !== null) this.wallet -= wallet;
    this.options.count("deposited", 1);
  }

  private async topUp(reading: WithdrawerReading): Promise<void> {
    await this.chain.topUp();
    const after = await this.chain.read();
    const paid = after.collateral - reading.collateral;
    if (paid > 0n) {
      this.principal = principalAfterDeposit(this.principal, reading.collateral, paid);
      this.options.count("deposited", 1);
    }
    this.adopt(after);
  }

  private async open(market: WithdrawerMarket): Promise<void> {
    if (market.mark <= 0n) return;
    const side = this.options.random.nextBool() ? "buy" : "sell";
    this.fundingAt = market.fundingIndex;
    const { filled } = await placeWithFollowUps(
      smallOrderSize(market),
      async (lots) =>
        this.filled(
          await this.chain.place({
            side,
            price: worstPrice(market, side),
            size: lots,
            reduceOnly: false,
          }),
          side,
          "open a position",
        ),
      (placed) => placed,
    );
    if (filled > 0n) this.options.count("traded", 1);
    else this.fundingAt = null;
  }

  private async close(market: WithdrawerMarket, position: bigint): Promise<void> {
    const filled = await this.closeLots(market, position);
    if (filled === absBigInt(position)) this.step = "withdrawPart";
  }

  private async closeLots(market: WithdrawerMarket, position: bigint): Promise<bigint> {
    const side = position > 0n ? "sell" : "buy";
    const { filled } = await placeWithFollowUps(
      absBigInt(position),
      async (lots) =>
        this.filled(
          await this.chain.place({
            side,
            price: worstPrice(market, side),
            size: lots,
            reduceOnly: true,
          }),
          side,
          "close the position",
        ),
      (placed) => placed,
    );
    return filled;
  }

  private filled(placed: TakerPlaced, side: "buy" | "sell", what: string): TakerPlaced {
    if (placed.refused) this.refused(what, placed.refused);
    if (this.ledger !== null) this.ledger += flowOf(placed, side);
    return placed;
  }

  /** What the profit wait lets out now: the principal, or collateral when that is less; null when it does not wait or the principal is unknown. */
  private heldBack(reading: WithdrawerReading): bigint | null {
    if (!reading.profitWaits || this.principal === null) return null;
    return minBigInt(this.principal, maxBigInt(reading.collateral, 0n));
  }

  private async withdrawPart(reading: WithdrawerReading): Promise<void> {
    this.step = "probe";
    if (reading.collateral < 2n) return;
    const percent = BigInt(this.options.random.nextInt(PART_PERCENT.least, PART_PERCENT.most));
    const part = maxBigInt(1n, (reading.collateral * percent) / 100n);
    const held = this.heldBack(reading);
    const amount = held === null ? part : minBigInt(part, held);
    if (amount >= 1n) await this.withdraw(amount, reading);
  }

  /** While profit waits: one atom above what it lets out, which must be held back, then exactly that, which must land. */
  private async probe(reading: WithdrawerReading): Promise<void> {
    const held = this.heldBack(reading);
    if (held === null) return this.withdrawAll(reading);
    this.step = "withdrawAll";
    if (await this.withdraw(held + 1n, reading)) return;
    if (held >= 1n) await this.withdraw(held, reading);
  }

  /** Everything collateral holds, or while profit waits all it lets out. */
  private async withdrawAll(reading: WithdrawerReading): Promise<void> {
    this.step = "deposit";
    const amount = this.heldBack(reading) ?? reading.collateral;
    if (amount >= 1n) await this.withdraw(amount, reading);
  }

  /**
   * Withdraws `amount` from the seat as `reading` shows it, and checks what the program did against
   * the profit wait and, once it lands, what reached the wallet and what left collateral. True when
   * it landed.
   */
  private async withdraw(amount: bigint, reading: WithdrawerReading): Promise<boolean> {
    const held = this.heldBack(reading);
    const expected: Expected = held === null ? "either" : amount > held ? "held" : "passes";
    const outcome = await this.chain.withdraw(amount);
    if ("refused" in outcome) {
      this.refusedWithdrawal(amount, held, expected, outcome);
      return false;
    }
    const after = await this.chain.read();
    const failures: string[] = [];
    if (expected === "held") {
      failures.push(
        `a withdrawal of ${amount} landed while profit waits, above the ${held} paid in`,
      );
    }
    if (expected === "passes") this.options.count("profitWaitPassed", 1);
    const reached =
      after.wallet !== null && reading.wallet !== null ? after.wallet - reading.wallet : amount;
    if (reached !== amount) {
      failures.push(`asked to withdraw ${amount}, and ${reached} reached the wallet`);
    }
    const taken = reading.collateral - after.collateral;
    if (taken !== amount) {
      failures.push(`asked to withdraw ${amount}, and collateral fell by ${taken}`);
    }
    this.fail(failures);
    this.principal = principalAfterWithdrawal(this.principal, after.collateral + amount, amount);
    this.options.count("withdrawn", 1);
    this.adopt(after);
    return true;
  }

  private refusedWithdrawal(
    amount: bigint,
    held: bigint | null,
    expected: Expected,
    outcome: { refused: string; profitWaiting: boolean },
  ): void {
    if (expected === "held" && outcome.profitWaiting) {
      this.options.count("profitWaitRefused", 1);
    } else if (expected === "held") {
      this.fail([
        `a withdrawal of ${amount}, above the ${held} paid in while profit waits, was refused with ${outcome.refused}, not by the profit wait`,
      ]);
    } else if (expected === "passes" && outcome.profitWaiting) {
      this.fail([
        `a withdrawal of ${amount}, at or below the ${held} paid in, was held back by the profit wait`,
      ]);
    } else {
      this.refused(`withdraw ${amount}`, outcome.refused);
    }
  }
}
