import {
  BPS_PER_WHOLE,
  ceilDiv,
  maxBigInt,
  roundDownToStep,
  roundUpToStep,
} from "../engine/money.js";
import { placeWithFollowUps } from "../engine/venue-orders.js";
import {
  EXIT_LIMIT,
  ExitBook,
  entitledLots,
  type ExitKind,
  type ExitListing,
  type ExitOrder,
  type ExitReplaced,
  type ExitSet,
  type InvariantFailure,
  type ListedExit,
} from "./exit-book.js";
import type { SeededRandom } from "./rng.js";

/** A market as the trader sizes its orders and places its triggers, in the program's units. */
export interface ExitMarket {
  mark: bigint;
  tick: bigint;
  minSize: bigint;
  minNotional: bigint;
}

/** An order that fills what it can at once and keeps nothing resting. */
export interface ExitTraderOrder {
  side: "buy" | "sell";
  /** The worst price it fills at. */
  price: bigint;
  size: bigint;
  reduceOnly: boolean;
  exits: ExitOrder[];
}

export interface ExitTraderPlaced {
  filled: bigint;
  /** The program cut it at a limit, and the rest may be sent again. */
  cut: boolean;
  /** One entry per exit it carried, in the order given; absent when the program's answer did not say. */
  exits?: ExitSet[];
  /** Why it did not run, when it did not. */
  refused?: string;
}

/** One market of one seat, as the exit trader reaches it. A call that never ran throws. */
export interface ExitChain {
  market(): Promise<ExitMarket>;
  place(order: ExitTraderOrder): Promise<ExitTraderPlaced>;
  list(): Promise<ExitListing>;
  replace(handle: bigint, exit: ExitOrder): Promise<ExitReplaced>;
  /** False when the program held no exit under `handle`. */
  cancel(handle: bigint): Promise<boolean>;
  /** How many exits went. */
  cancelAll(): Promise<number>;
}

export type ExitCounter =
  "set" | "replaced" | "cancelled" | "fired" | "listed" | "invariantFailures";

interface ExitTraderOptions {
  name: string;
  random: SeededRandom;
  count(counter: ExitCounter, by: number): void;
  /** One line worth a look: each invariant failure, and each exit the program refused. */
  report(line: string): void;
}

const SHARES_BPS = [1_000, 2_000, 2_500, 5_000];
const NEAR_BPS = { least: 10, most: 30 };
const FAR_BPS = { least: 500, most: 1_000 };
const NEAR_CHANCE = 0.4;
const WHOLE_CHANCE = 0.25;
/** How far past the mark the trader's own orders may fill. */
const WORST_PRICE_BPS = 100n;
/** Room over the market's minimum in every exit's size, so a trigger moved later still closes enough. */
const SIZE_ROOM_PERCENT = 125n;

const describeFailure = (failure: InvariantFailure): string => {
  switch (failure.kind) {
    case "overLimit":
      return `${failure.listed} exits listed, more than the ${EXIT_LIMIT} a position may carry`;
    case "missing":
      return `exit ${failure.handle} is missing: gone from the listing though the position did not shrink`;
    case "extra":
      return `exit ${failure.handle} is extra: listed though the trader never set it`;
    case "firedStillListed":
      return `exit ${failure.handle} fired and is still listed`;
  }
};

/**
 * Trades one market from one seat to exercise take profits and stop losses: it opens a position
 * with up to eight exits sent with the order, then moves, cancels or takes them all back, and reads
 * them back from the program before and after every action to check them against what it set.
 */
export class ExitTrader {
  private readonly book = new ExitBook();
  private listing: ExitListing = { exits: [], position: 0n };
  private started = false;
  /** False after a round that failed: what the program holds is then unknown, and is read again without a check. */
  private inStep = false;

  constructor(
    private readonly chain: ExitChain,
    private readonly options: ExitTraderOptions,
  ) {}

  /** One round: the exits read back and checked, then one action. */
  async tick(): Promise<void> {
    try {
      if (!this.started) {
        await this.startClean();
        this.started = true;
        return;
      }
      const market = await this.chain.market();
      const listing = await this.list();
      if (this.inStep) this.check(listing, market.mark);
      else this.book.adopt(listing);
      this.inStep = true;
      await this.act(market);
    } catch (error) {
      this.inStep = false;
      throw error;
    }
  }

  private async act(market: ExitMarket): Promise<void> {
    const { random } = this.options;
    const { position } = this.book;
    if (position === 0n) return this.open(market);
    const held = this.listing.exits;
    if (held.length === 0) return this.close(market);
    const roll = random.next();
    if (roll < 0.3) return this.replace(market, random.pick(held));
    if (roll < 0.5) return this.cancelOne(market, random.pick(held));
    if (roll < 0.6) return this.close(market);
  }

  /** Takes back every exit and closes any position a previous run left, then holds what the program shows. */
  private async startClean(): Promise<void> {
    const market = await this.chain.market();
    this.options.count("cancelled", await this.chain.cancelAll());
    const { position } = await this.list();
    if (position !== 0n) await this.closeLots(market, position);
    this.book.adopt(await this.list());
    this.inStep = true;
  }

  private async open(market: ExitMarket): Promise<void> {
    if (market.mark <= 0n) return;
    const { random } = this.options;
    const side = random.nextBool() ? "buy" : "sell";
    const long = side === "buy";
    const exits = this.planExits(market, long);
    const tries: ExitTraderPlaced[] = [];
    const { filled } = await placeWithFollowUps(
      this.sizeFor(market, exits),
      async (size) => {
        const placed = await this.chain.place({
          side,
          price: worstPrice(market, side),
          size,
          reduceOnly: false,
          exits: tries.length === 0 ? exits : [],
        });
        tries.push(placed);
        return placed;
      },
      (placed) => placed,
    );
    this.book.moved(long ? filled : -filled);
    const [first] = tries;
    if (first?.refused) this.refused(`open with ${exits.length} exits`, first.refused);
    const sets = first?.exits;
    if (sets?.length !== exits.length) {
      this.book.adopt(await this.list());
      return;
    }
    const kept = sets.flatMap((set, at) => {
      const exit = exits[at]!;
      if (set.refused) this.refused(`set ${exit.kind} at ${exit.trigger}`, set.refused);
      return set.handle === null
        ? []
        : [{ handle: set.handle, kind: exit.kind, trigger: exit.trigger }];
    });
    this.book.set(kept);
    this.options.count("set", kept.length);
    await this.listAndCheck(market.mark);
  }

  /** Takes back every exit, then closes the position with orders that only reduce it. */
  private async close(market: ExitMarket): Promise<void> {
    this.options.count("cancelled", await this.chain.cancelAll());
    this.book.cancelledAll();
    await this.listAndCheck(market.mark);
    const { position } = this.book;
    if (position === 0n) return;
    await this.closeLots(market, position);
    await this.listAndCheck(market.mark);
  }

  private async closeLots(market: ExitMarket, position: bigint): Promise<void> {
    const side = position > 0n ? "sell" : "buy";
    const { filled } = await placeWithFollowUps(
      position > 0n ? position : -position,
      (size) =>
        this.chain.place({
          side,
          price: worstPrice(market, side),
          size,
          reduceOnly: true,
          exits: [],
        }),
      (placed) => placed,
    );
    this.book.moved(position > 0n ? -filled : filled);
  }

  /** Moves the exit's trigger, keeping what it closes: the whole position, or the lots it has left. */
  private async replace(market: ExitMarket, exit: ListedExit): Promise<void> {
    const whole = exit.whole || exit.shareBps >= 10_000;
    const lots = entitledLots(exit) - exit.executed;
    if (!whole && lots < 1) return;
    const next: ExitOrder = {
      kind: exit.kind,
      whole,
      ...(whole ? {} : { lots }),
      trigger: this.triggerFor(market, exit.kind, this.book.position > 0n),
    };
    const replaced = await this.chain.replace(exit.handle, next);
    if ("refused" in replaced) {
      this.refused(`replace exit ${exit.handle}`, replaced.refused);
    } else {
      this.book.replaced(exit.handle, {
        handle: replaced.handle,
        kind: next.kind,
        trigger: next.trigger,
      });
      this.options.count("replaced", 1);
    }
    await this.listAndCheck(market.mark);
  }

  private async cancelOne(market: ExitMarket, exit: ListedExit): Promise<void> {
    if (await this.chain.cancel(exit.handle)) {
      this.book.cancelled(exit.handle);
      this.options.count("cancelled", 1);
    }
    await this.listAndCheck(market.mark);
  }

  private async list(): Promise<ExitListing> {
    this.listing = await this.chain.list();
    this.options.count("listed", 1);
    return this.listing;
  }

  private async listAndCheck(mark: bigint): Promise<void> {
    this.check(await this.list(), mark);
  }

  private check(listing: ExitListing, mark: bigint): void {
    const { failures, fired } = this.book.check(listing, mark);
    this.options.count("fired", fired);
    this.options.count("invariantFailures", failures.length);
    for (const failure of failures) {
      this.options.report(`INVARIANT FAILED ${this.options.name}: ${describeFailure(failure)}`);
    }
  }

  private refused(what: string, why: string): void {
    this.options.report(`${this.options.name}: the program refused to ${what}: ${why}`);
  }

  /**
   * Between one and eight exits of either kind, a share of the order or the whole of it, some near
   * the mark so they fire and some far from it. The take profits' shares never add up to more than
   * the whole, a whole one counting as all of it; stop losses stand each on its own.
   */
  private planExits(market: ExitMarket, long: boolean): ExitOrder[] {
    const { random } = this.options;
    let takeProfitLeft = 10_000;
    return Array.from({ length: random.nextInt(1, EXIT_LIMIT) }, () => {
      const whole = random.next() < WHOLE_CHANCE;
      const shareBps = random.pick(SHARES_BPS);
      let kind: ExitKind = random.nextBool() ? "takeProfit" : "stopLoss";
      if (kind === "takeProfit") {
        const takes = whole ? 10_000 : shareBps;
        if (takes > takeProfitLeft) kind = "stopLoss";
        else takeProfitLeft -= takes;
      }
      return {
        kind,
        whole,
        ...(whole ? {} : { shareBps }),
        trigger: this.triggerFor(market, kind, long),
      };
    });
  }

  /** A trigger on the market's tick, rounded away from the mark and at least a tick from it. */
  private triggerFor(market: ExitMarket, kind: ExitKind, long: boolean): bigint {
    const { random } = this.options;
    const band = random.next() < NEAR_CHANCE ? NEAR_BPS : FAR_BPS;
    const bps = BigInt(random.nextInt(band.least, band.most));
    const offset = maxBigInt(market.tick, (market.mark * bps) / BPS_PER_WHOLE);
    return (kind === "takeProfit") === long
      ? roundUpToStep(market.mark + offset, market.tick)
      : roundDownToStep(market.mark - offset, market.tick);
  }

  /** An order large enough that every exit it carries closes the market's minimum at its trigger, with room to spare. */
  private sizeFor(market: ExitMarket, exits: ExitOrder[]): bigint {
    const leastAt = (price: bigint): bigint =>
      maxBigInt(market.minSize, ceilDiv(market.minNotional, price));
    const least = exits.reduce((size, exit) => {
      const atTrigger = leastAt(exit.trigger);
      const needs = exit.whole
        ? atTrigger
        : ceilDiv(atTrigger * BPS_PER_WHOLE, BigInt(exit.shareBps ?? 10_000));
      return maxBigInt(size, needs);
    }, leastAt(market.mark));
    return ceilDiv(least * SIZE_ROOM_PERCENT, 100n);
  }
}

const worstPrice = (market: ExitMarket, side: "buy" | "sell"): bigint => {
  const buying = side === "buy";
  const bps = buying ? BPS_PER_WHOLE + WORST_PRICE_BPS : BPS_PER_WHOLE - WORST_PRICE_BPS;
  const price = (market.mark * bps) / BPS_PER_WHOLE;
  return buying ? roundUpToStep(price, market.tick) : roundDownToStep(price, market.tick);
};
