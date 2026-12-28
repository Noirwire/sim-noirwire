import { maxBigInt } from "../engine/money.js";
import type { SeededRandom } from "./rng.js";

/** One holder's place in the vault: its free shares, what waits for the close, and what it is owed. */
export interface VaultEntryReading {
  shares: bigint;
  pendingDeposit: bigint;
  pendingWithdraw: bigint;
  /** Atoms owed to the holder: a refunded deposit or a paid withdrawal, until a claim moves them to its seat. */
  claim: bigint;
}

/** The maker vault as its public account shows it, the holder's entry in it, and the holder's seat. */
export interface VaultReading {
  /** Why nobody can use the vault now, or null when it is open for business. */
  closed: string | null;
  /** The vault takes a deposit request from the holder's owner. */
  admits: boolean;
  epoch: number;
  totalShares: bigint;
  /** The equity the last close left the vault at. */
  equity: bigint;
  /** Every deposit the vault has priced into shares, ever. */
  priced: bigint;
  /** Every withdrawal the vault has paid, ever. */
  paidOut: bigint;
  minDeposit: bigint;
  /** When the epoch's requests close and the epoch can be closed, in the rollup's unix seconds. */
  nextCutoff: number;
  nowSeconds: number;
  entry: VaultEntryReading;
  /** The holder's seat's collateral. */
  collateral: bigint;
}

export type VaultCalled = { ran: true } | { refused: string; nothingPending: boolean };

/** The maker vault, as one holder reaches it. A call that never ran throws. */
export interface VaultChain {
  read(): Promise<VaultReading>;
  requestDeposit(amount: bigint): Promise<VaultCalled>;
  requestWithdraw(shares: bigint): Promise<VaultCalled>;
  /** Ends the epoch: anyone may, once its cutoff has passed. */
  closeEpoch(): Promise<VaultCalled>;
  claim(): Promise<VaultCalled>;
}

export type VaultCounter = "requested" | "closed" | "settled" | "claimed" | "invariantFailures";

interface VaultDepositorOptions {
  name: string;
  /** The owner key of the holder's seat, as the admin allows it. */
  owner: string;
  random: SeededRandom;
  count(counter: VaultCounter, by: number): void;
  /** One line worth a look: each invariant failure, each refusal, and each wait. */
  report(line: string): void;
}

const DEPOSIT_PERCENT = { least: 5, most: 15 };

const isPending = (entry: VaultEntryReading): boolean =>
  entry.pendingDeposit > 0n || entry.pendingWithdraw > 0n;

/**
 * Exercises the maker vault from one seat: it requests a deposit, waits for the epoch's cutoff and
 * closes the epoch, then requests a withdrawal of its shares, closes again and claims what it was
 * paid. Each close is checked against the price it struck, read from the vault's own totals: the
 * shares a deposit got and the atoms a withdrawal got. Each claim is checked to have moved exactly
 * what was owed onto the seat, once: a second claim right after it must find nothing pending.
 */
export class VaultDepositor {
  /** The latest reading while the holder had a request waiting for the close; what the close is checked against. */
  private waiting: VaultReading | null = null;
  private closedNoted = false;
  private doorNoted = false;
  private shortNoted = false;

  constructor(
    private readonly chain: VaultChain,
    private readonly options: VaultDepositorOptions,
  ) {}

  /** One round: any close since the last round checked, then one call. */
  async tick(): Promise<void> {
    const reading = await this.chain.read();
    if (reading.closed !== null) return this.waitWhileClosed(reading.closed);
    this.closedNoted = false;
    this.settledSince(reading);
    if (isPending(reading.entry)) this.waiting = reading;
    if (reading.entry.claim > 0n) return this.claim(reading);
    if (reading.nowSeconds >= reading.nextCutoff) return this.close(reading);
    if (isPending(reading.entry)) return;
    if (reading.entry.shares > 0n) return this.requestWithdraw(reading);
    return this.requestDeposit(reading);
  }

  private waitWhileClosed(why: string): void {
    if (this.closedNoted) return;
    this.closedNoted = true;
    this.options.report(`${this.options.name}: ${why}, so the depositor waits`);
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

  private async requestDeposit(reading: VaultReading): Promise<void> {
    if (!reading.admits) {
      if (!this.doorNoted) {
        this.options.report(
          `${this.options.name}: the vault does not admit owner ${this.options.owner}: the vault admin puts it on the allow list`,
        );
      }
      this.doorNoted = true;
      return;
    }
    this.doorNoted = false;
    const percent = BigInt(
      this.options.random.nextInt(DEPOSIT_PERCENT.least, DEPOSIT_PERCENT.most),
    );
    const amount = maxBigInt(reading.minDeposit, (reading.collateral * percent) / 100n);
    if (amount >= reading.collateral) {
      if (!this.shortNoted) {
        this.options.report(
          `${this.options.name}: the seat holds ${reading.collateral} of collateral, short of the vault's least deposit of ${reading.minDeposit}`,
        );
      }
      this.shortNoted = true;
      return;
    }
    this.shortNoted = false;
    const called = await this.chain.requestDeposit(amount);
    if ("refused" in called) return this.refused(`take a deposit of ${amount}`, called.refused);
    this.options.count("requested", 1);
    this.waiting = await this.chain.read();
  }

  private async requestWithdraw(reading: VaultReading): Promise<void> {
    const { shares } = reading.entry;
    const asked = this.options.random.nextBool() ? shares : maxBigInt(1n, shares / 2n);
    const called = await this.chain.requestWithdraw(asked);
    if ("refused" in called) {
      return this.refused(`take a withdrawal of ${asked} shares`, called.refused);
    }
    this.options.count("requested", 1);
    this.waiting = await this.chain.read();
  }

  /** Closes the epoch, or finds someone else closed it first. */
  private async close(reading: VaultReading): Promise<void> {
    const called = await this.chain.closeEpoch();
    const after = await this.chain.read();
    if ("refused" in called && after.epoch === reading.epoch) {
      return this.refused(`close epoch ${reading.epoch}`, called.refused);
    }
    if (!("refused" in called)) this.options.count("closed", 1);
    this.settledSince(after);
  }

  /**
   * Checks what the close between the waiting reading and `reading` gave the holder. The close
   * struck the vault at the equity `e` it left before this epoch's deposits and withdrawals, so `e`
   * is the equity after less what it priced plus what it paid; `T` is the shares before it. A
   * deposit gets `floor(deposit * T / e)` shares, or is refunded whole; a withdrawal gets
   * `floor(shares * e / T)`, or its shares back.
   */
  private settledSince(reading: VaultReading): void {
    const before = this.waiting;
    if (!before || reading.epoch === before.epoch) return;
    this.waiting = null;
    if (reading.epoch !== before.epoch + 1) return;
    const total = before.totalShares;
    const struck =
      reading.equity - (reading.priced - before.priced) + (reading.paidOut - before.paidOut);
    const shares = reading.entry.shares - before.entry.shares;
    const claimed = reading.entry.claim - before.entry.claim;
    const { pendingDeposit, pendingWithdraw } = before.entry;
    const { name } = this.options;
    const failures: string[] = [];
    if (pendingDeposit > 0n) {
      const minted = struck > 0n ? (pendingDeposit * total) / struck : 0n;
      if (minted >= 1n && shares === minted && claimed === 0n) {
        this.options.count("settled", 1);
      } else if (shares === 0n && claimed === pendingDeposit) {
        this.options.report(
          `${name}: the close of epoch ${before.epoch} refunded the deposit of ${pendingDeposit}`,
        );
      } else {
        failures.push(
          `the close of epoch ${before.epoch} gave ${shares} shares and ${claimed} back for a deposit of ${pendingDeposit}; at the struck equity ${struck} over ${total} shares it mints ${minted}`,
        );
      }
    }
    if (pendingWithdraw > 0n && total > 0n) {
      const pay = (pendingWithdraw * struck) / total;
      if (pay >= 1n && claimed === pay && shares === 0n) {
        this.options.count("settled", 1);
      } else if (claimed === 0n && shares === pendingWithdraw) {
        this.options.report(
          `${name}: the close of epoch ${before.epoch} gave the ${pendingWithdraw} shares back unpaid`,
        );
      } else {
        failures.push(
          `the close of epoch ${before.epoch} paid ${claimed} and gave back ${shares} shares for a withdrawal of ${pendingWithdraw}; at the struck equity ${struck} over ${total} shares it pays ${pay}`,
        );
      }
    }
    this.fail(failures);
  }

  /** Claims what is owed, checks it moved onto the seat once, and asks again to make sure nothing is left. */
  private async claim(reading: VaultReading): Promise<void> {
    const owed = reading.entry.claim;
    const called = await this.chain.claim();
    if ("refused" in called) return this.refused(`pay the claim of ${owed}`, called.refused);
    this.options.count("claimed", 1);
    const after = await this.chain.read();
    const failures: string[] = [];
    if (after.entry.claim !== 0n) {
      failures.push(`the claim of ${owed} left ${after.entry.claim} to claim`);
    }
    const credited = after.collateral - reading.collateral;
    if (credited !== owed) {
      failures.push(`the claim of ${owed} raised the seat's collateral by ${credited}`);
    }
    const again = await this.chain.claim();
    if (!("refused" in again)) {
      failures.push(`a second claim right after the claim of ${owed} landed: it was claimed twice`);
    } else if (!again.nothingPending) {
      this.refused("answer a second claim with nothing pending", again.refused);
    }
    this.fail(failures);
  }
}
