import { SCALE } from "../engine/money.js";
import { minOrderNotionalOf } from "../markets/catalogue.js";
import type {
  MarketId,
  MarketInfo,
  OrderView,
  TraderKey,
  TraderState,
  Venue,
} from "../engine/types.js";
import {
  quotesOf,
  type GlobalSettings,
  type MarketInput,
  type MarketPlan,
} from "../markets/quote-plan.js";
import {
  type KeptOrders,
  type SharedPlanInput,
  fitsLimits,
  planShared,
} from "../markets/shared-plan.js";
import type { CycleVerdict, HouseMaker, PlannedLadder, SharedQuotes } from "./house-maker.js";

export interface SharedHouseOptions {
  /** The one seat every maker of the budget trades from. */
  trader: TraderKey;
  quoteToken: string;
  /** What the seat is funded with: the whole budget of all the markets. */
  seatFloat: bigint;
  /** The rules of the plan that do not differ by market. */
  settings: GlobalSettings;
  onError(market: MarketId, error: unknown): void;
  onRecovered(market: MarketId): void;
}

/** What one cycle's plan is built from, kept for the plan to be made again once the cancels are known. */
interface Cycle {
  input: Omit<SharedPlanInput, "kept">;
  kept: KeptOrders[];
  /** The makers that take their orders off and place the plan's. */
  participants: Set<MarketId>;
  arrived: Set<MarketId>;
  finished: Set<MarketId>;
  ladders: Map<MarketId, PlannedLadder>;
  released: boolean;
  release: () => void;
  open: Promise<void>;
  /** The orders each maker had on the book when the cycle began. */
  standing: (market: MarketId) => KeptOrders["orders"];
  ids: (market: MarketId) => number;
}

const ladderOf = (plan: MarketPlan | undefined): PlannedLadder => ({
  bid: plan ? quotesOf(plan.bid) : [],
  ask: plan ? quotesOf(plan.ask) : [],
});

const standingIn = (seat: TraderState, market: MarketId): OrderView[] =>
  seat.openOrders.filter((open) => open.market === market);

/**
 * Plans for all the markets of one seat together, and has the makers carry the plan out. Each
 * cycle it reads the seat and the markets once, asks every maker what its risk rules allow, makes
 * one plan from the seat's equity, its positions and the orders that stay, and has the makers move
 * to it: those that quote nothing take their orders off first, then those whose ladder changes take
 * theirs off, and only when every one of those cancels has been answered does any of them place.
 * A cancel that fails leaves its orders on the book, and the plan is made again around them before
 * anything is placed, so what is placed is within what is free. A maker that places nothing new
 * (its ladder is as planned, its position has not moved) keeps its orders, which count against the
 * plan like any others.
 */
export class SharedHouse implements SharedQuotes {
  readonly trader: TraderKey;
  private readonly makers: HouseMaker[] = [];
  private cycleNow: Cycle | null = null;
  private seatOpen = false;
  private reseating: Promise<void> | null = null;
  private readonly failing = new Set<MarketId>();

  constructor(private readonly options: SharedHouseOptions) {
    this.trader = options.trader;
  }

  /** Puts a maker under this plan. Its `shared` option must be this house. */
  add(maker: HouseMaker): void {
    this.makers.push(maker);
  }

  async openSeat(venue: Venue): Promise<void> {
    if (this.seatOpen) return;
    await venue.deposit(this.trader, this.options.quoteToken, this.options.seatFloat);
    this.seatOpen = true;
  }

  reseat(venue: Venue): Promise<void> {
    this.reseating ??= venue
      .deposit(this.trader, this.options.quoteToken, this.options.seatFloat)
      .finally(() => {
        this.reseating = null;
      });
    return this.reseating;
  }

  ladder(market: MarketId): PlannedLadder | null {
    return this.cycleNow?.ladders.get(market) ?? null;
  }

  cancelled(market: MarketId): Promise<void> {
    const cycle = this.cycleNow;
    if (cycle === null || !cycle.participants.has(market)) return Promise.resolve();
    cycle.arrived.add(market);
    this.openIfAllCancelled(cycle);
    return cycle.open;
  }

  /**
   * Once every maker of the cycle has cancelled or is done: a maker that is done without a confirmed
   * cancel may still have orders on the book, so the plan is made again around them.
   */
  private openIfAllCancelled(cycle: Cycle): void {
    if (cycle.released) return;
    const pending = [...cycle.participants].some(
      (market) => !cycle.arrived.has(market) && !cycle.finished.has(market),
    );
    if (pending) return;
    cycle.released = true;
    const stuck = this.makers.filter(
      (maker) =>
        cycle.participants.has(maker.market) && !cycle.arrived.has(maker.market) && maker.mayStand,
    );
    if (stuck.length > 0) {
      const kept = [
        ...cycle.kept,
        ...stuck.map((maker) => ({
          marketId: cycle.ids(maker.market),
          orders: cycle.standing(maker.market),
        })),
      ];
      const plans = planShared({ ...cycle.input, kept }, this.options.settings);
      cycle.ladders = new Map(
        [...cycle.participants].map((market) => [
          market,
          ladderOf(plans.find((plan) => plan.marketId === cycle.ids(market))),
        ]),
      );
    }
    cycle.release();
  }

  /** One cycle for every maker of the budget. A maker whose tick fails is reported, and does not stop the others. */
  async cycle(venue: Venue): Promise<void> {
    const seat = await venue.traderState(this.trader);
    const markets = await venue.markets();
    const verdicts = await Promise.all(
      this.makers.map((maker) => maker.beginCycle(venue, { seat, markets })),
    );
    const failures = new Map<MarketId, unknown>();
    const tick = async (maker: HouseMaker): Promise<void> => {
      try {
        await maker.tick(venue);
      } catch (error) {
        failures.set(maker.market, error);
      } finally {
        this.cycleNow?.finished.add(maker.market);
        if (this.cycleNow) this.openIfAllCancelled(this.cycleNow);
      }
    };
    const quiet = this.makers.filter((_, at) => verdicts[at]!.quote === null);
    await Promise.all(quiet.map(tick));
    await this.carryOut(venue, seat, markets, verdicts, tick);
    for (const maker of this.makers) {
      const failure = failures.get(maker.market);
      if (failures.has(maker.market)) {
        this.failing.add(maker.market);
        this.options.onError(maker.market, failure);
      } else if (this.failing.delete(maker.market)) {
        this.options.onRecovered(maker.market);
      }
    }
  }

  private async carryOut(
    venue: Venue,
    seat: TraderState,
    infos: MarketInfo[],
    verdicts: CycleVerdict[],
    tick: (maker: HouseMaker) => Promise<void>,
  ): Promise<void> {
    const ids = (market: MarketId): number =>
      this.makers.findIndex((maker) => maker.market === market);
    const standing = (market: MarketId): KeptOrders["orders"] =>
      standingIn(seat, market).map((open) => ({ side: open.side, size: open.remainingSize }));
    const managed = new Set(this.makers.map((maker) => maker.market));
    const leverages = infos.filter((info) => managed.has(info.id)).map((info) => info.maxLeverage);
    const input = {
      account: {
        equity: seat.equity,
        maxLeverage: leverages.length > 0 ? Math.min(...leverages) : 0,
      },
      markets: this.makers.map((maker, at) =>
        this.marketInput(
          at,
          maker.market,
          infos.find((info) => info.id === maker.market),
          verdicts[at]!,
        ),
      ),
      otherOrders: seat.openOrders.filter((open) => !managed.has(open.market)).length,
    };
    const { settings } = this.options;
    const kept: KeptOrders[] = this.makers.flatMap((maker, at) =>
      verdicts[at]!.quote === null && maker.mayStand
        ? [{ marketId: at, orders: standing(maker.market) }]
        : [],
    );
    const ideal = planShared({ ...input, kept }, settings);
    const quoting = this.makers.filter((_, at) => verdicts[at]!.quote !== null);
    // A maker whose ladder is the plan's keeps its orders, as long as those and the plan for all the others fit together.
    const staying: KeptOrders[] = quoting
      .filter(
        (maker) =>
          !maker.needsRequote(
            ladderOf(ideal.find((plan) => plan.marketId === ids(maker.market))),
            verdicts[ids(maker.market)]!.position,
          ),
      )
      .map((maker) => ({ marketId: ids(maker.market), orders: standing(maker.market) }));
    const placedBy = (stay: readonly KeptOrders[]): MarketPlan[] =>
      ideal.filter((plan) => !stay.some((entry) => entry.marketId === plan.marketId));
    while (
      staying.length > 0 &&
      !fitsLimits({ ...input, kept: [...kept, ...staying] }, placedBy(staying))
    ) {
      staying.pop();
    }
    const placing = new Set(
      quoting
        .filter((maker) => !staying.some((entry) => entry.marketId === ids(maker.market)))
        .map((maker) => maker.market),
    );
    const base = [...kept, ...staying];
    const plans = placedBy(staying);
    let release = (): void => {};
    const open = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cycle: Cycle = {
      input,
      kept: base,
      participants: placing,
      arrived: new Set(),
      finished: new Set(),
      ladders: new Map(
        [...placing].map((market) => [
          market,
          ladderOf(plans.find((plan) => plan.marketId === ids(market))),
        ]),
      ),
      released: false,
      release,
      open,
      standing,
      ids,
    };
    this.cycleNow = cycle;
    try {
      await Promise.all(quoting.map(tick));
    } finally {
      this.cycleNow = null;
    }
  }

  private marketInput(
    at: number,
    market: MarketId,
    info: MarketInfo | undefined,
    verdict: CycleVerdict,
  ): MarketInput {
    const { quote } = verdict;
    const markPrice = quote?.centre ?? info?.markPrice ?? 0n;
    return {
      marketId: at,
      markPrice,
      priceAgeMs: 0,
      session: "open",
      position: verdict.position,
      volatilityBps: quote ? quote.extraSpreadBps / this.options.settings.volatilityShare : 0,
      sinceOpenMs: null,
      tickSize: quote?.tickSize ?? info?.tickSize ?? 1n,
      lotSize: quote?.lotSize ?? info?.lotSize ?? 1n,
      stopped: quote === null,
      ...(quote?.positionCap === undefined ? {} : { positionCap: quote.positionCap }),
      settings: {
        baseHalfSpreadBps: quote?.baseSpreadBps ?? 0,
        sizePerSide: quote ? (BigInt(quote.levels) * quote.levelUnits * markPrice) / SCALE : 0n,
        levels: quote?.levels ?? 0,
        maxPosition: quote?.positionLimitNotional ?? 0n,
        minOrderNotional: minOrderNotionalOf(market),
      },
    };
  }
}
