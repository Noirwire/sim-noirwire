import type { DepositChain, SignatureRow } from "../rollup/deposit-chain.js";
import type { ChainTransaction } from "../rollup/deposit-reading.js";
import { type DepositProgress, type QuestState, keyRecordName } from "./quest-state.js";

const SIGNATURES_PER_PAGE = 100;
const MAX_PAGES_PER_WALLET = 10;
export const MAX_TRANSACTIONS_PER_SWEEP = 100;
export const MAX_WALLETS_PER_SWEEP = 20;
/** How much of one sweep's transaction budget a single deposit key may use. */
export const MAX_TRANSACTIONS_PER_KEY = 25;
/** How many deposit keys of one wallet are followed. */
export const MAX_KEYS_PER_WALLET = 3;
/** How much of one sweep's transaction budget is kept back for the deposit keys already known, while there are any. */
export const TRANSACTIONS_RESERVED_FOR_KEYS = 25;
/** The most one key may take from that reserve in one sweep, so no key can use all of it. */
export const RESERVE_PER_KEY = 5;

/** A deposit key a wallet's sponsored FUND transaction named, and the slot of the earliest such transaction. */
export interface Lead {
  key: string;
  slot: number;
}

export interface DepositWatch {
  chain: DepositChain;
  /** Whether the transaction holds a qualifying deposit made by this wallet. */
  qualifies(wallet: string, transaction: ChainTransaction): boolean;
  /**
   * The deposit key this wallet's transaction moved USDC to, when the deposit counts only once that
   * key has made a deposit of its own after it; null otherwise. Needs `keyQualifies`.
   */
  lead?(wallet: string, transaction: ChainTransaction): Lead | null;
  /** Whether the transaction holds a qualifying deposit made by this key, in a slot after `afterSlot`. */
  keyQualifies?(key: string, transaction: ChainTransaction, afterSlot: number): boolean;
}

interface Reading {
  deposited: boolean;
  lead: Lead | null;
}

export interface DepositCheckerOptions extends DepositWatch {
  state: QuestState;
  onError(what: string, error: unknown): void;
}

interface Budget {
  transactions: number;
}

/**
 * What a sweep may fetch: `wallet` for the wallets' own histories, and `key` kept back for the
 * deposit keys already known, so a long wallet history cannot leave them nothing. Keys use the
 * wallet's share as well once theirs is spent; a sweep with no known key leaves nothing back.
 */
interface Pool {
  wallet: number;
  key: number;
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
  /** Where the next sweep starts among the known deposit keys, so every one is reached in turn. */
  private keyCursor = 0;

  constructor(private readonly options: DepositCheckerOptions) {}

  /** The wallets, out of those given, that have a qualifying deposit. Bounded work per call. */
  async check(wallets: readonly string[]): Promise<string[]> {
    const turn = this.rotation % Math.max(1, wallets.length);
    this.rotation += MAX_WALLETS_PER_SWEEP;
    const chosen = [...wallets.slice(turn), ...wallets.slice(0, turn)].slice(
      0,
      MAX_WALLETS_PER_SWEEP,
    );
    const { state } = this.options;
    const keysWaiting = chosen.some(
      (wallet) =>
        !state.deposit(wallet)?.deposited && (state.deposit(wallet)?.leads?.length ?? 0) > 0,
    );
    const reserved = keysWaiting ? TRANSACTIONS_RESERVED_FOR_KEYS : 0;
    const budget = { wallet: MAX_TRANSACTIONS_PER_SWEEP - reserved, key: reserved };
    const deposited = new Set<string>();
    for (const wallet of chosen) {
      if (await this.checkWallet(wallet, budget)) deposited.add(wallet);
    }
    for (const wallet of await this.checkKeys(
      chosen.filter((wallet) => !deposited.has(wallet)),
      budget,
    )) {
      deposited.add(wallet);
    }
    return [...deposited];
  }

  private async checkWallet(wallet: string, budget: Pool): Promise<boolean> {
    const known = this.options.state.deposit(wallet);
    if (known?.deposited) return true;
    if (this.inFlight.has(wallet)) return false;
    this.inFlight.add(wallet);
    const { qualifies, lead } = this.options;
    const share = { transactions: budget.wallet };
    try {
      return await this.lookThrough(
        wallet,
        known ?? { wallet, cursor: null, deposited: false },
        share,
        (transaction) => ({
          deposited: qualifies(wallet, transaction),
          lead: lead?.(wallet, transaction) ?? null,
        }),
      );
    } finally {
      budget.wallet = share.transactions;
      this.inFlight.delete(wallet);
    }
  }

  /**
   * Reads the deposit keys the wallets' sponsored FUND transactions named, starting where the last
   * sweep stopped, and returns the wallets whose key has made a qualifying deposit.
   */
  private async checkKeys(wallets: readonly string[], budget: Pool): Promise<string[]> {
    const { keyQualifies, state, onError } = this.options;
    if (!keyQualifies) return [];
    const pairs = wallets.flatMap((wallet) =>
      (state.deposit(wallet)?.leads ?? []).map((lead) => ({ wallet, lead })),
    );
    if (pairs.length === 0) return [];
    const start = this.keyCursor % pairs.length;
    const found = new Set<string>();
    let visited = 0;
    for (let at = 0; at < pairs.length; at += 1) {
      if (budget.key + budget.wallet <= 0) break;
      const { wallet, lead } = pairs[(start + at) % pairs.length];
      visited += 1;
      if (found.has(wallet)) continue;
      if (!(await this.checkKey(lead, budget, keyQualifies))) continue;
      const progress = state.deposit(wallet);
      if (!progress) continue;
      try {
        await state.setDeposit({ ...progress, deposited: true });
      } catch (error) {
        onError("saving the deposit quest progress", error);
      }
      found.add(wallet);
    }
    this.keyCursor = start + visited;
    return [...found];
  }

  /** Reads one key's signatures with a share of the sweep's budget, so a busy key cannot use it all. */
  private async checkKey(
    lead: Lead,
    budget: Pool,
    keyQualifies: NonNullable<DepositWatch["keyQualifies"]>,
  ): Promise<boolean> {
    const name = keyRecordName(lead.key);
    const known = this.options.state.deposit(name);
    if (known?.deposited) return true;
    if (this.inFlight.has(name)) return false;
    this.inFlight.add(name);
    const fromReserve = Math.min(budget.key, RESERVE_PER_KEY);
    const share = {
      transactions: Math.min(MAX_TRANSACTIONS_PER_KEY, fromReserve + budget.wallet),
    };
    const before = share.transactions;
    try {
      return await this.lookThrough(
        name,
        known ?? { wallet: name, cursor: null, deposited: false },
        share,
        (transaction) => ({
          deposited: keyQualifies(lead.key, transaction, lead.slot),
          lead: null,
        }),
        lead.key,
      );
    } finally {
      const used = before - share.transactions;
      const reserveUsed = Math.min(used, fromReserve);
      budget.key -= reserveUsed;
      budget.wallet -= used - reserveUsed;
      this.inFlight.delete(name);
    }
  }

  private async lookThrough(
    wallet: string,
    start: DepositProgress,
    budget: Budget,
    read: (transaction: ChainTransaction) => Reading,
    address: string = wallet,
  ): Promise<boolean> {
    const { chain, onError } = this.options;
    /** The earliest slot seen for each key this look found. */
    const leads = new Map<string, number>();
    let top = start.scan?.top ?? null;
    let resume = start.scan?.resume ?? null;
    let finished = false;
    let deposited = false;
    for (let page = 0; page < MAX_PAGES_PER_WALLET && !finished && !deposited; page += 1) {
      let rows: SignatureRow[];
      try {
        rows = await chain.signaturesOf(address, {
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
          const reading = read(transaction);
          deposited = reading.deposited;
          if (reading.lead !== null) {
            const seen = leads.get(reading.lead.key);
            if (seen === undefined || reading.lead.slot < seen) {
              leads.set(reading.lead.key, reading.lead.slot);
            }
          }
        }
        resume = row.signature;
        if (deposited) break;
      }
      if (stopped) break;
      finished = rows.length < SIGNATURES_PER_PAGE;
    }
    return this.remember(start, { top, resume, finished, deposited, leads });
  }

  private async remember(
    start: DepositProgress,
    look: {
      top: string | null;
      resume: string | null;
      finished: boolean;
      deposited: boolean;
      leads: Map<string, number>;
    },
  ): Promise<boolean> {
    const { wallet } = start;
    const merged = new Map((start.leads ?? []).map((lead) => [lead.key, lead.slot]));
    /** Keys now known to have been funded earlier than before: what they did since then was read against a later slot. */
    const earlier: string[] = [];
    for (const [key, slot] of look.leads) {
      const seen = merged.get(key);
      if (seen !== undefined && slot >= seen) continue;
      if (seen !== undefined) earlier.push(key);
      merged.set(key, slot);
    }
    const kept = [...merged].slice(0, MAX_KEYS_PER_WALLET).map(([key, slot]) => ({ key, slot }));
    const withLeads = kept.length > 0 ? { leads: kept } : {};
    let next: DepositProgress;
    if (look.deposited) {
      next = { wallet, cursor: start.cursor, deposited: true, ...withLeads };
    } else if (look.finished) {
      next = { wallet, cursor: look.top ?? start.cursor, deposited: false, ...withLeads };
    } else if (look.top !== null && look.resume !== null) {
      next = {
        wallet,
        cursor: start.cursor,
        deposited: false,
        scan: { top: look.top, resume: look.resume },
        ...withLeads,
      };
    } else {
      return false;
    }
    if (JSON.stringify(next) === JSON.stringify(start)) return false;
    try {
      for (const key of earlier) {
        const record = this.options.state.deposit(keyRecordName(key));
        if (record && !record.deposited) {
          await this.options.state.setDeposit({
            wallet: record.wallet,
            cursor: null,
            deposited: false,
          });
        }
      }
      await this.options.state.setDeposit(next);
    } catch (error) {
      this.options.onError("saving the deposit quest progress", error);
    }
    return look.deposited;
  }
}
