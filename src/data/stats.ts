import { isBotTrader } from "../bots/bot-traders.js";
import type { ExitCounter } from "../bots/exit-trader.js";
import type { IsolatedCounter } from "../bots/isolated-trader.js";
import type { VaultCounter } from "../bots/vault-depositor.js";
import type { WithdrawerCounter } from "../bots/withdrawer.js";
import { mulDivScale } from "../engine/money.js";
import type { Fill, TraderKey } from "../engine/types.js";
import { percentile } from "./percentile.js";

export type FillOrigin = "user" | "bot";

interface ActivityCounters {
  orders: number;
  fills: number;
  volume: bigint;
}

export interface LatencyStats {
  medianMs: number;
  p99Ms: number;
  sampleSize: number;
  measuredFrom: string;
}

export interface PublicStats {
  user: ActivityCounters;
  bot: ActivityCounters;
  tradersTotal: number;
  latency: LatencyStats;
  updatedAtMs: number;
  botOrdersOutcomeUnknown: UnknownOutcomes;
  botOrdersCutAtLimit: CutOrders;
  exits: ExitCounts;
  isolated: IsolatedCounts;
  withdrawals: WithdrawalCounts;
  vault: VaultCounts;
}

/** What the exit traders did with their take profits and stop losses, and the listings that broke an invariant. Not persisted. */
type ExitCounts = Record<ExitCounter, number>;

/** What the isolated traders did with their buckets, and the reads that broke an invariant. Not persisted. */
type IsolatedCounts = Record<IsolatedCounter, number>;

/** What the withdrawers paid in and took out, how the profit wait met them, and the reads that broke an invariant. Not persisted. */
type WithdrawalCounts = Record<WithdrawerCounter, number>;

/** What the vault depositors asked of the maker vault, and the closes and claims that broke an invariant. Not persisted. */
type VaultCounts = Record<VaultCounter, number>;

/** Bot orders whose remainder the program cancelled at the most fills one order makes, or the most resting orders it walks past. Not persisted. */
interface CutOrders {
  fillLimit: number;
  walkLimit: number;
}

/**
 * Bot orders whose outcome could not be told in time, and what became of
 * each once the venue's clock had passed its expiry. None of them is counted
 * in `bot.orders` until it has settled as executed.
 */
interface UnknownOutcomes {
  total: number;
  settledExecutedLate: number;
  settledExpired: number;
  stillUnknown: number;
}

/** The counters as they are written to disk: volumes as decimal strings, since JSON has no bigint. */
export interface StoredStats {
  user: StoredCounters;
  bot: StoredCounters;
  userTraders: string[];
  botTraders: string[];
  unknown: UnknownOutcomes;
}

type StoredCounters = Omit<ActivityCounters, "volume"> & { volume: string };

const emptyCounters = (): ActivityCounters => ({ orders: 0, fills: 0, volume: 0n });

const storedCounters = (counters: ActivityCounters): StoredCounters => ({
  ...counters,
  volume: counters.volume.toString(),
});

const loadCounters = (target: ActivityCounters, stored: StoredCounters): void => {
  target.orders = stored.orders;
  target.fills = stored.fills;
  target.volume = BigInt(stored.volume);
};

/**
 * Whether a fill past the saved tape cursor belongs in the counters (a fill at
 * or below it was counted before the snapshot and never gets here). With
 * counters restored from a snapshot, each such fill counts once, whether it
 * arrived live or while the process was down. Without them, only what
 * happened since this process started counts.
 */
export const countsFill = (
  fill: { timestampMs: number },
  restored: boolean,
  countingSinceMs: number,
): boolean => restored || fill.timestampMs >= countingSinceMs;

const DEFAULT_LATENCY_WINDOW = 500;

/**
 * Bot and user activity in separate counters: the two are never merged into
 * one number. A fill names no trader, so whoever records one says whose it
 * was at the moment it is produced; it is never guessed afterwards.
 */
export class StatsTracker {
  private readonly userTraders = new Set<TraderKey>();
  private readonly botTraders = new Set<TraderKey>();
  private readonly userCounters = emptyCounters();
  private readonly botCounters = emptyCounters();
  private readonly latencyMs: number[] = [];
  private readonly cut: CutOrders = { fillLimit: 0, walkLimit: 0 };
  private readonly exits: ExitCounts = {
    set: 0,
    replaced: 0,
    cancelled: 0,
    fired: 0,
    listed: 0,
    invariantFailures: 0,
  };
  private readonly isolated: IsolatedCounts = {
    switched: 0,
    movedIn: 0,
    movedOut: 0,
    overdrawRefused: 0,
    traded: 0,
    reconciled: 0,
    invariantFailures: 0,
  };
  private readonly withdrawals: WithdrawalCounts = {
    deposited: 0,
    traded: 0,
    withdrawn: 0,
    profitWaitRefused: 0,
    profitWaitPassed: 0,
    invariantFailures: 0,
  };
  private readonly vault: VaultCounts = {
    requested: 0,
    closed: 0,
    settled: 0,
    claimed: 0,
    invariantFailures: 0,
  };
  private readonly unknown: UnknownOutcomes = {
    total: 0,
    settledExecutedLate: 0,
    settledExpired: 0,
    stillUnknown: 0,
  };

  constructor(
    private readonly latencyWindowSize = DEFAULT_LATENCY_WINDOW,
    private readonly latencyMeasuredFrom = "http:request",
  ) {}

  recordOrder(trader: TraderKey): void {
    (isBotTrader(trader) ? this.botCounters : this.userCounters).orders += 1;
    this.recordTrader(trader);
  }

  recordTrader(trader: TraderKey): void {
    (isBotTrader(trader) ? this.botTraders : this.userTraders).add(trader);
  }

  /**
   * For a venue where a user's order is private and only a public total is
   * known: the user count is that total less the bots' own orders.
   */
  setUserOrders(count: number): void {
    this.userCounters.orders = Math.max(0, count);
  }

  recordBotOrderUnknown(): void {
    this.unknown.total += 1;
    this.unknown.stillUnknown += 1;
  }

  /** A bot's order the program cut at a limit: an ordinary outcome, counted apart from the unknown ones. */
  recordBotOrderCut(limit: keyof CutOrders): void {
    this.cut[limit] += 1;
  }

  recordExits(counter: ExitCounter, by: number): void {
    this.exits[counter] += by;
  }

  recordIsolated(counter: IsolatedCounter, by: number): void {
    this.isolated[counter] += by;
  }

  recordWithdrawals(counter: WithdrawerCounter, by: number): void {
    this.withdrawals[counter] += by;
  }

  recordVault(counter: VaultCounter, by: number): void {
    this.vault[counter] += by;
  }

  recordBotOrderSettled(executedLate: boolean): void {
    this.unknown.stillUnknown -= 1;
    if (executedLate) this.unknown.settledExecutedLate += 1;
    else this.unknown.settledExpired += 1;
  }

  /** Every trader that has placed an order or been funded, for the liquidation scan. */
  allTraderKeys(): TraderKey[] {
    return [...this.userTraders, ...this.botTraders];
  }

  recordFill(fill: Fill, origin: FillOrigin): void {
    const counters = origin === "bot" ? this.botCounters : this.userCounters;
    counters.fills += 1;
    counters.volume += mulDivScale(fill.price, fill.size);
  }

  toStored(): StoredStats {
    return {
      user: storedCounters(this.userCounters),
      bot: storedCounters(this.botCounters),
      userTraders: [...this.userTraders],
      botTraders: [...this.botTraders],
      unknown: { ...this.unknown },
    };
  }

  restore(stored: StoredStats): void {
    loadCounters(this.userCounters, stored.user);
    loadCounters(this.botCounters, stored.bot);
    for (const trader of stored.userTraders) this.userTraders.add(trader);
    for (const trader of stored.botTraders) this.botTraders.add(trader);
    Object.assign(this.unknown, stored.unknown);
  }

  recordLatency(sampleMs: number): void {
    this.latencyMs.push(sampleMs);
    if (this.latencyMs.length > this.latencyWindowSize) this.latencyMs.shift();
  }

  snapshot(nowMs: number): PublicStats {
    const sorted = [...this.latencyMs].sort((a, b) => a - b);
    return {
      user: { ...this.userCounters },
      bot: { ...this.botCounters },
      botOrdersOutcomeUnknown: { ...this.unknown },
      botOrdersCutAtLimit: { ...this.cut },
      exits: { ...this.exits },
      isolated: { ...this.isolated },
      withdrawals: { ...this.withdrawals },
      vault: { ...this.vault },
      tradersTotal: this.userTraders.size + this.botTraders.size,
      latency: {
        medianMs: percentile(sorted, 0.5),
        p99Ms: percentile(sorted, 0.99),
        sampleSize: sorted.length,
        measuredFrom: this.latencyMeasuredFrom,
      },
      updatedAtMs: nowMs,
    };
  }
}
