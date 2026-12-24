import type { ProgramMakerConfig } from "../config/program-maker.js";
import { absBigInt } from "../engine/money.js";
import { firstLine } from "../logging/first-line.js";
import type {
  ProgramAdapter,
  ProgramMarketView,
  RefusalReason,
  RestingOrder,
} from "../markets/program-adapter.js";
import { type DesiredOrder, planProgramQuotes } from "../markets/program-plan.js";
import type { KeptOrders } from "../markets/shared-plan.js";
import { backoffDelayMs } from "../scheduling/backoff.js";
import { MAKER_LIMITS } from "./maker-limits.js";
import { PriceHistory } from "./maker-safety.js";

const BPS = 10_000n;

const REFUSAL_TEXT: Record<RefusalReason | "failed call", string> = {
  "stale-price": "its price, or the price of a market the maker holds, is not fresh",
  "closed-session": "its session is closed and the order would open a position",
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
export const sameLadder = (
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

/**
 * Keeps the house maker's quotes on the program current. Each round reads the markets and the
 * account once, plans every market from one budget, and touches only the markets whose resting
 * ladder is no longer the plan: orders that must go (a closed or stale market, a price that is
 * moving too fast) are cancelled first, then the changed ladders are replaced, market by market,
 * within `maxWritesPerRound` calls. A market the program refuses an order in is left alone for a
 * growing wait, with one log line saying why. A cancel that fails leaves its orders on the book,
 * and the plan is made again around them before anything is placed.
 */
export class ProgramMaker {
  private readonly histories = new Map<number, PriceHistory>();
  private readonly backing = new Map<number, Backing>();
  private readonly noted = new Map<number, string>();

  constructor(
    private readonly adapter: ProgramAdapter,
    private readonly config: ProgramMakerConfig,
    private readonly write: (line: string) => void = () => {},
    private readonly now: () => number = () => Date.now(),
  ) {}

  async round(): Promise<RoundReport> {
    const now = this.now();
    const [markets, account] = await Promise.all([
      this.adapter.readMarkets(),
      this.adapter.readAccount(),
    ]);
    const { volatilityBps, pulled } = this.watch(markets, now);
    const planInput = { config: this.config, markets, account, volatilityBps, pulled };
    const plan = planProgramQuotes(planInput);
    const report: RoundReport = {
      writes: 0,
      placed: 0,
      cancelled: 0,
      refused: [],
      deferred: [],
      halted: plan.halted,
    };
    this.say(-1, plan.halted);
    const standingOf = (marketId: number): RestingOrder[] =>
      account.orders.filter((order) => order.marketId === marketId);
    const wantedOf = (orders: readonly DesiredOrder[], marketId: number): DesiredOrder[] =>
      orders.filter((order) => order.marketId === marketId);
    const ids = this.config.markets.map((market) => market.marketId);
    const changed = ids.filter(
      (id) => !sameLadder(standingOf(id), wantedOf(plan.orders, id), this.config),
    );
    const isPull = (id: number): boolean => wantedOf(plan.orders, id).length === 0;
    const waiting = (id: number): boolean => (this.backing.get(id)?.until ?? 0) > now;
    const cleared = new Set<number>();
    const stuck = new Set<number>();
    const placing: number[] = [];
    const ordered = [...changed.filter(isPull), ...changed.filter((id) => !isPull(id))];
    for (const id of ordered) {
      this.say(id, plan.reasons.get(id) ?? null);
      const standing = standingOf(id);
      const cost =
        (standing.length > 0 ? 1 : 0) + (isPull(id) ? 0 : wantedOf(plan.orders, id).length);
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
          stuck.add(id);
          this.refuse(report, id, "failed call", `cancel failed: ${firstLine(error)}`, now);
          continue;
        }
      }
      if (!isPull(id)) placing.push(id);
    }
    const remaining: KeptOrders[] = ids
      .filter((id) => standingOf(id).length > 0 && !cleared.has(id))
      .map((id) => ({
        marketId: id,
        orders: standingOf(id).map((order) => ({ side: order.side, size: order.size })),
      }));
    const mustReplan = remaining.some((entry) => changed.includes(entry.marketId));
    const orders = mustReplan
      ? planProgramQuotes({ ...planInput, kept: remaining }).orders
      : plan.orders;
    for (const id of placing) {
      await this.place(report, id, wantedOf(orders, id), now);
    }
    return report;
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
    for (const view of markets) {
      if (!view.fresh || view.price === null || view.price <= 0n) continue;
      const history = this.histories.get(view.marketId) ?? new PriceHistory();
      this.histories.set(view.marketId, history);
      history.record(now, view.price);
      volatilityBps.set(view.marketId, history.rangeBps(MAKER_LIMITS.volatilityWindowMs, now));
      if (history.rangeBps(MAKER_LIMITS.moveWindowMs, now) > MAKER_LIMITS.moveBps) {
        pulled.add(view.marketId);
      }
    }
    return { volatilityBps, pulled };
  }
}
