import type { DepositChain, SignatureRow } from "../rollup/deposit-chain.js";
import type { ChainTransaction } from "../rollup/deposit-reading.js";
import type { DepositProgress, QuestState } from "./quest-state.js";

const SIGNATURES_PER_PAGE = 100;
const MAX_PAGES_PER_WALLET = 10;
export const MAX_TRANSACTIONS_PER_SWEEP = 100;
export const MAX_WALLETS_PER_SWEEP = 20;

export interface DepositWatch {
  chain: DepositChain;
  /** Whether the transaction holds a qualifying deposit made by this wallet. */
  qualifies(wallet: string, transaction: ChainTransaction): boolean;
}

export interface DepositCheckerOptions extends DepositWatch {
  state: QuestState;
  onError(what: string, error: unknown): void;
}

interface Budget {
  transactions: number;
}

/**
 * Looks for the first qualifying deposit of a wallet in its own transactions on Solana. It keeps,
 * per wallet, the signature up to which everything has been checked, so a signature is fetched
 * once, and the fact that a deposit was found. A look through the signatures newer than that
 * works from the newest down, a bounded amount per call, and remembers where it stopped: the
 * checked-through signature moves up only when the look has reached it, so no signature in
 * between is skipped however many there are. Whatever goes wrong with the endpoint finds nothing
 * and is tried again on the next call.
 */
export class DepositChecker {
  private readonly inFlight = new Set<string>();
  private rotation = 0;

  constructor(private readonly options: DepositCheckerOptions) {}

  /** The wallets, out of those given, that have a qualifying deposit. Bounded work per call. */
  async check(wallets: readonly string[]): Promise<string[]> {
    const turn = this.rotation % Math.max(1, wallets.length);
    this.rotation += MAX_WALLETS_PER_SWEEP;
    const chosen = [...wallets.slice(turn), ...wallets.slice(0, turn)].slice(
      0,
      MAX_WALLETS_PER_SWEEP,
    );
    const budget = { transactions: MAX_TRANSACTIONS_PER_SWEEP };
    const deposited: string[] = [];
    for (const wallet of chosen) {
      if (await this.checkWallet(wallet, budget)) deposited.push(wallet);
    }
    return deposited;
  }

  private async checkWallet(wallet: string, budget: Budget): Promise<boolean> {
    const known = this.options.state.deposit(wallet);
    if (known?.deposited) return true;
    if (this.inFlight.has(wallet)) return false;
    this.inFlight.add(wallet);
    try {
      return await this.lookThrough(
        wallet,
        known ?? { wallet, cursor: null, deposited: false },
        budget,
      );
    } finally {
      this.inFlight.delete(wallet);
    }
  }

  private async lookThrough(
    wallet: string,
    start: DepositProgress,
    budget: Budget,
  ): Promise<boolean> {
    const { chain, qualifies, onError } = this.options;
    let top = start.scan?.top ?? null;
    let resume = start.scan?.resume ?? null;
    let finished = false;
    let deposited = false;
    for (let page = 0; page < MAX_PAGES_PER_WALLET && !finished && !deposited; page += 1) {
      let rows: SignatureRow[];
      try {
        rows = await chain.signaturesOf(wallet, {
          ...(resume ? { before: resume } : {}),
          ...(start.cursor ? { until: start.cursor } : {}),
          limit: SIGNATURES_PER_PAGE,
        });
      } catch (error) {
        onError("reading a wallet's signatures for the deposit quest", error);
        break;
      }
      top ??= rows[0]?.signature ?? null;
      let stopped = false;
      for (const row of rows) {
        if (!row.failed) {
          if (budget.transactions <= 0) {
            stopped = true;
            break;
          }
          budget.transactions -= 1;
          let transaction: ChainTransaction | null;
          try {
            transaction = await chain.transaction(row.signature);
          } catch (error) {
            onError("reading a wallet's transaction for the deposit quest", error);
            stopped = true;
            break;
          }
          if (transaction === null) {
            stopped = true;
            break;
          }
          deposited = qualifies(wallet, transaction);
        }
        resume = row.signature;
        if (deposited) break;
      }
      if (stopped) break;
      finished = rows.length < SIGNATURES_PER_PAGE;
    }
    return this.remember(start, { top, resume, finished, deposited });
  }

  private async remember(
    start: DepositProgress,
    look: { top: string | null; resume: string | null; finished: boolean; deposited: boolean },
  ): Promise<boolean> {
    const { wallet } = start;
    let next: DepositProgress;
    if (look.deposited) {
      next = { wallet, cursor: start.cursor, deposited: true };
    } else if (look.finished) {
      next = { wallet, cursor: look.top ?? start.cursor, deposited: false };
    } else if (look.top !== null && look.resume !== null) {
      next = {
        wallet,
        cursor: start.cursor,
        deposited: false,
        scan: { top: look.top, resume: look.resume },
      };
    } else {
      return false;
    }
    if (JSON.stringify(next) === JSON.stringify(start)) return false;
    try {
      await this.options.state.setDeposit(next);
    } catch (error) {
      this.options.onError("saving the deposit quest progress", error);
    }
    return look.deposited;
  }
}
