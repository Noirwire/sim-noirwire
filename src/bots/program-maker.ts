import type { ProgramMakerConfig } from "../config/program-maker.js";
import { absBigInt } from "../engine/money.js";
import { firstLine } from "../logging/first-line.js";
import type {
  ProgramAccountView,
  ProgramAdapter,
  ProgramMarketView,
  RefusalReason,
  RestingOrder,
} from "../markets/program-adapter.js";
import { type DesiredOrder, type ProgramPlan, planProgramQuotes } from "../markets/program-plan.js";
import type { KeptOrders } from "../markets/shared-plan.js";
import { backoffDelayMs } from "../scheduling/backoff.js";
import type { LossStopLatch } from "./loss-stop-latch.js";
import type { ControlMode } from "./maker-control.js";
import { MAKER_LIMITS } from "./maker-limits.js";
import { PriceHistory } from "./maker-safety.js";

const BPS = 10_000n;

const REFUSAL_TEXT: Record<RefusalReason | "failed call", string> = {
  "stale-price": "its price, or the price of a market the maker holds, is not fresh",
  "closed-session":
    "its session is closed, or the market takes no new order, and a shared order is always new",
  "show-cap": "the order is above the market's show cap",
  "bad-grid": "the price or size is off the market's tick or lot",
  "order-limit": "the maker has the most orders the program allows",
  "unknown-market": "the program has no such market",
  rejected: "the program rejected the order",
  "failed call": "the call to the program failed",
};

export interface RoundReport {
  writes: number;
  placed: number;
  cancelled: number;
  refused: { marketId: number; reason: RefusalReason | "failed call" }[];
  /** Markets that needed work this round and were left for the next: no room in the call budget, or backing off. */
  deferred: number[];
  halted: string | null;
}

interface Backing {
  failures: number;
  until: number;
}

const bySideAndPrice = (side: "buy" | "sell") => (a: { price: bigint }, b: { price: bigint }) =>
  a.price === b.price ? 0 : a.price < b.price === (side === "sell") ? -1 : 1;

/**
 * Whether the ladder on the book already serves as the plan: the same number of orders on each
 * side, each within the price threshold and no larger than planned by more than that threshold
 * (the plan shrinks a ladder in units as the price rises) nor much smaller.
 */
const sameLadder = (
  standing: readonly RestingOrder[],
  desired: readonly DesiredOrder[],
  config: Pick<ProgramMakerConfig, "requoteThresholdBps" | "sizeToleranceBps">,
): boolean =>
  (["buy", "sell"] as const).every((side) => {
    const have = standing.filter((order) => order.side === side).sort(bySideAndPrice(side));
    const want = desired.filter((order) => order.side === side).sort(bySideAndPrice(side));
    return (
      have.length === want.length &&
      have.every((order, at) => {
        const plan = want[at]!;
        return (
          absBigInt(order.price - plan.price) * BPS <=
            plan.price * BigInt(config.requoteThresholdBps) &&
          order.size * BPS <= plan.size * (BPS + BigInt(config.requoteThresholdBps)) &&
          order.size * BPS >= plan.size * (BPS - BigInt(config.sizeToleranceBps))
        );
      })
    );
  });

export interface ProgramMakerHooks {
  /** What an operator asked of the maker through the kill switch. A throw holds the maker at the soft stop. */
  mode?: () => Promise<ControlMode>;
  /** Called after a round that made no failed call, for the health ping. */
  afterGoodRound?: () => void;
  /** Where a loss stop is kept, so that a restart stays stopped until an operator clears it. */
  lossStop?: Pick<LossStopLatch, "tripped" | "trip" | "where">;
}

const inMarket = <T extends { marketId: number }>(orders: readonly T[], marketId: number): T[] =>
  orders.filter((order) => order.marketId === marketId);

/** Keys of the notes that are not about one market, so that each is said once for as long as it holds. */
const HALT_KEY = -1;
const WATCH_KEY = -2;
const SWITCH_KEY = -3;
const LOSS_STOP_KEY = -4;

/**
 * Keeps the house maker's quotes on the program current. Each round reads the markets and the
 * account once, plans every market from one budget, and touches only the markets whose resting
 * ladder is no longer the plan: orders that must go (a closed or stale market, a price that is
 * moving too fast) are cancelled first, then the changed ladders are replaced, market by market,
 * within `maxWritesPerRound` calls. A market the program refuses an order in is left alone for a
 * growing wait, with one log line saying why. A cancel that fails leaves its orders on the book,
 * and the plan is made again around them before anything is placed. A market shows nothing until
 * its price has been watched for the length of the move window, and nothing at all while the kill
 * switch is set: a shared order cannot reduce, so a soft stop and a hard stop both pull every quote.
 */
export class ProgramMaker {
  private readonly histories = new Map<number, PriceHistory>();
  private readonly backing = new Map<number, Backing>();
  private readonly noted = new Map<number, string>();
  private stopped = false;
  private stopOnRecord = false;

  constructor(
    private readonly adapter: ProgramAdapter,
    private readonly config: ProgramMakerConfig,
    private readonly write: (line: string) => void = () => {},
    private readonly now: () => number = () => Date.now(),
    private readonly hooks: ProgramMakerHooks = {},
  ) {}

  /** Takes every resting order off every market, as at shutdown. Returns the markets that could not be cleared. */
  async withdraw(): Promise<number[]> {
    const failed: number[] = [];
    for (const { marketId } of this.config.markets) {
      try {
        await this.adapter.cancelAll(marketId);
      } catch {
        failed.push(marketId);
      }
    }
    return failed;
  }

  private async switchMode(): Promise<ControlMode> {
    if (!this.hooks.mode) return "run";
    try {
      const mode = await this.hooks.mode();
      this.say(SWITCH_KEY, null);
      return mode;
    } catch (error) {
      this.say(
        SWITCH_KEY,
        `the kill switch cannot be read (${firstLine(error)}), held at the soft stop`,
      );
      return "reduce";
    }
  }

  /** Whether a loss stop from before a restart is on record, read until the stop trips in this process. */
  private async stopOnFile(): Promise<{ recorded: boolean } | { unreadable: unknown }> {
    if (this.stopped || !this.hooks.lossStop) return { recorded: false };
    try {
      return { recorded: await this.hooks.lossStop.tripped() };
    } catch (error) {
      return { unreadable: error };
    }
  }

  /**
   * Why every quote is pulled for the loss stop, or null while it has not tripped. It trips the
   * first round the seat's equity is past the loss limit under its budget, or when a stop is on
   * record from before a restart, and holds from then on. A stop that could not be put on record
   * is written again each round, and a record that cannot be read holds the quotes pulled.
   */
  private async lossStop(
    equity: bigint,
    now: number,
    onFile: { recorded: boolean } | { unreadable: unknown },
  ): Promise<string | null> {
    const record = this.hooks.lossStop;
    if (record && "unreadable" in onFile) {
      return `the loss stop file ${record.where} cannot be read (${firstLine(onFile.unreadable)}), so every quote stays pulled`;
    }
    if ("recorded" in onFile && onFile.recorded) this.stopped = this.stopOnRecord = true;
    const floor = (this.config.budget * (BPS - BigInt(MAKER_LIMITS.drawdownStopBps))) / BPS;
    if (equity < floor) this.stopped = true;
    if (!this.stopped) return null;
    const limit = `loss stop: equity fell more than ${MAKER_LIMITS.drawdownStopBps / 100}% under the budget`;
    if (!record) return `${limit}; it stays pulled until the service restarts`;
    if (!this.stopOnRecord) {
      try {
        await record.trip(equity, now);
        this.stopOnRecord = true;
        this.say(LOSS_STOP_KEY, null);
      } catch (error) {
        this.say(
          LOSS_STOP_KEY,
          `the loss stop could not be written to ${record.where} (${firstLine(error)}); a restart would quote again, so it is written again next round`,
        );
      }
    }
    return `${limit}; it stays pulled until an operator removes ${record.where} and restarts the service`;
  }

  async round(): Promise<RoundReport> {
    const now = this.now();
    const [markets, account, mode, onFile] = await Promise.all([
      this.adapter.readMarkets(),
      this.adapter.readAccount(),
      this.switchMode(),
      this.stopOnFile(),
    ]);
    const { volatilityBps, pulled } = this.watch(markets, now);
    const planInput = { config: this.config, markets, account, volatilityBps, pulled };
    const lossStopped = await this.lossStop(account.equity, now, onFile);
    const pulledReason =
      lossStopped ?? (mode === "run" ? null : `the kill switch is set to ${mode}`);
    const planFor = (kept?: readonly KeptOrders[]): ProgramPlan =>
      pulledReason === null
        ? planProgramQuotes({ ...planInput, kept })
        : { orders: [], reasons: new Map(), halted: pulledReason };
    const plan = planFor();
    const report: RoundReport = {
      writes: 0,
      placed: 0,
      cancelled: 0,
      refused: [],
      deferred: [],
      halted: plan.halted,
    };
    this.say(HALT_KEY, plan.halted);
    const ids = this.config.markets.map((market) => market.marketId);
    const changed = ids.filter(
      (id) => !sameLadder(inMarket(account.orders, id), inMarket(plan.orders, id), this.config),
    );
    const { cleared, placing } = await this.clearChangedLadders(
      report,
      plan,
      account,
      changed,
      now,
    );
    const remaining: KeptOrders[] = ids
      .filter((id) => inMarket(account.orders, id).length > 0 && !cleared.has(id))
      .map((id) => ({
        marketId: id,
        orders: inMarket(account.orders, id).map((order) => ({
          side: order.side,
          size: order.size,
        })),
      }));
    const mustReplan = remaining.some((entry) => changed.includes(entry.marketId));
    const orders = mustReplan ? planFor(remaining).orders : plan.orders;
    for (const id of placing) {
      await this.place(report, id, inMarket(orders, id), now);
    }
    if (plan.orders.length > 0 && report.refused.length === 0) this.hooks.afterGoodRound?.();
    return report;
  }

  /**
   * Takes the standing orders off every market whose ladder is no longer the plan, the markets to
   * pull first, within the round's call budget. Returns the markets cleared and the ones to place in.
   */
  private async clearChangedLadders(
    report: RoundReport,
    plan: ProgramPlan,
    account: ProgramAccountView,
    changed: readonly number[],
    now: number,
  ): Promise<{ cleared: Set<number>; placing: number[] }> {
    const isPull = (id: number): boolean => inMarket(plan.orders, id).length === 0;
    const waiting = (id: number): boolean => (this.backing.get(id)?.until ?? 0) > now;
    const cleared = new Set<number>();
    const placing: number[] = [];
    const ordered = [...changed.filter(isPull), ...changed.filter((id) => !isPull(id))];
    for (const id of ordered) {
      this.say(id, plan.reasons.get(id) ?? null);
      const standing = inMarket(account.orders, id);
      const cost =
        (standing.length > 0 ? 1 : 0) + (isPull(id) ? 0 : inMarket(plan.orders, id).length);
      if ((!isPull(id) && waiting(id)) || report.writes + cost > this.config.maxWritesPerRound) {
        report.deferred.push(id);
        continue;
      }
      if (standing.length > 0) {
        report.writes += 1;
        try {
          await this.adapter.cancelAll(id);
          report.cancelled += standing.length;
          cleared.add(id);
        } catch (error) {
          this.refuse(report, id, "failed call", `cancel failed: ${firstLine(error)}`, now);
          continue;
        }
      }
      if (!isPull(id)) placing.push(id);
    }
    return { cleared, placing };
  }

  private async place(
    report: RoundReport,
    marketId: number,
    wanted: readonly DesiredOrder[],
    now: number,
  ): Promise<void> {
    for (const order of wanted) {
      if (report.writes >= this.config.maxWritesPerRound) {
        report.deferred.push(marketId);
        return;
      }
      report.writes += 1;
      try {
        const result = await this.adapter.placeSharedPostOnly(order);
        if (!result.accepted) {
          this.refuse(report, marketId, result.reason, result.detail, now, order.side);
          return;
        }
        report.placed += 1;
      } catch (error) {
        this.refuse(report, marketId, "failed call", firstLine(error), now, order.side);
        return;
      }
    }
    this.backing.delete(marketId);
  }

  private refuse(
    report: RoundReport,
    marketId: number,
    reason: RefusalReason | "failed call",
    detail: string | undefined,
    now: number,
    side?: "buy" | "sell",
  ): void {
    const failures = (this.backing.get(marketId)?.failures ?? 0) + 1;
    const waitMs = backoffDelayMs(failures, this.config.refusalBackoff);
    this.backing.set(marketId, { failures, until: now + waitMs });
    report.refused.push({ marketId, reason });
    const symbol = this.config.markets.find((market) => market.marketId === marketId)?.symbol;
    this.write(
      `sim-noirwire: program maker ${symbol ?? marketId}: ${side ? `a ${side} order refused` : "cancel failed"}, ` +
        `${REFUSAL_TEXT[reason]}${detail ? ` (${detail})` : ""}; leaving the market for ${Math.round(waitMs / 1_000)} s`,
    );
  }

  /** Says why a market shows nothing, once for as long as the reason is the same; null clears it. */
  private say(marketId: number, reason: string | null): void {
    if (reason === null) {
      this.noted.delete(marketId);
      return;
    }
    if (this.noted.get(marketId) === reason) return;
    this.noted.set(marketId, reason);
    const symbol = this.config.markets.find((market) => market.marketId === marketId)?.symbol;
    this.write(`sim-noirwire: program maker ${symbol ?? "all markets"}: no quotes, ${reason}`);
  }

  private watch(
    markets: readonly ProgramMarketView[],
    now: number,
  ): { volatilityBps: Map<number, number>; pulled: Set<number> } {
    const volatilityBps = new Map<number, number>();
    const pulled = new Set<number>();
    let watching = false;
    for (const view of markets) {
      if (!view.fresh || view.price === null || view.price <= 0n) continue;
      const history = this.histories.get(view.marketId) ?? new PriceHistory();
      this.histories.set(view.marketId, history);
      history.record(now, view.price);
      volatilityBps.set(view.marketId, history.rangeBps(MAKER_LIMITS.volatilityWindowMs, now));
      if (history.oldestAgeMs(now) < MAKER_LIMITS.moveWindowMs) {
        pulled.add(view.marketId);
        watching = true;
      } else if (history.rangeBps(MAKER_LIMITS.moveWindowMs, now) > MAKER_LIMITS.moveBps) {
        pulled.add(view.marketId);
      }
    }
    this.say(WATCH_KEY, watching ? "watching the prices for 10 s before it quotes" : null);
    return { volatilityBps, pulled };
  }
}
