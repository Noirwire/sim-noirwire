import { BPS_PER_WHOLE, absBigInt, ceilDiv, maxBigInt, minBigInt } from "../engine/money.js";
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

/** A market as the isolated trader sizes its orders and its bucket, in the program's units. */
export interface IsolatedMarket extends TakerMarket {
  /** The initial margin, in basis points of a position's notional. */
  imBps: number;
  fundingIndex: bigint;
  /** The exchange lets a seat hold a market in isolated margin. */
  isolatedOpen: boolean;
}

/** The seat on the trader's market, as its view reads back. */
export interface IsolatedSeat {
  collateral: bigint;
  /** Lots, positive long. */
  base: bigint;
  quote: bigint;
  /** The seat holds the market in isolated margin. */
  isolated: boolean;
  /** The bucket's cash; 0 while the market is in cross margin. */
  bucket: bigint;
  /** The most a move can take out of the bucket at the mark the reading saw. */
  removable: bigint;
}

export type ModeSwitched = { switched: true } | { refused: string };

/** The bucket's cash after a move that ran, or why the program refused it. */
export type BucketMoved = { cash: bigint } | { refused: string; bucketShort: boolean };

/** One market of one seat, as the isolated trader reaches it. A call that never ran throws. */
export interface IsolatedChain {
  market(): Promise<IsolatedMarket>;
  seat(): Promise<IsolatedSeat>;
  setMode(isolated: boolean): Promise<ModeSwitched>;
  /** Moves `amount` from collateral into the bucket, or out of it when negative. */
  move(amount: bigint): Promise<BucketMoved>;
  place(order: TakerOrder): Promise<TakerPlaced>;
}

export type IsolatedCounter =
  | "switched"
  | "movedIn"
  | "movedOut"
  | "overdrawRefused"
  | "traded"
  | "reconciled"
  | "invariantFailures";

interface IsolatedTraderOptions {
  name: string;
  random: SeededRandom;
  count(counter: IsolatedCounter, by: number): void;
  /** One line worth a look: each invariant failure, and each call the program refused. */
  report(line: string): void;
}

/** The bucket holds this many times the position's initial margin before the trader opens it. */
const BUCKET_MARGINS = 4n;
/** How far the mark may move the trader's way between its reading and a move out above the allowed amount, which must still be refused. */
const OVERDRAW_CUSHION_BPS = 200n;
const ADD_SHARE_PERCENT = { least: 5, most: 25 };
const ADD_CHANCE = 0.35;
const REMOVE_CHANCE = 0.35;

const marginName = (isolated: boolean): string => (isolated ? "isolated" : "cross");

/**
 * Trades one market from one seat in isolated margin to exercise its bucket: it switches the market
 * to isolated, moves money into the bucket, opens a position on it, adds and takes out margin, asks
 * to take out more than the program allows, closes, and switches back to cross once flat. Every
 * reading is checked against its model: the margin mode, the bucket's cash, and collateral plus the
 * bucket plus the position's quote against what was paid in less the fees and the fills' flows.
 */
export class IsolatedTrader {
  private isolated = false;
  /** The bucket's cash as the model holds it; null while it cannot be known. */
  private bucket: bigint | null = null;
  /** What collateral, the bucket and the position's quote come to; null while it cannot be known. */
  private ledger: bigint | null = null;
  /** The funding index the position was opened at; null while flat. */
  private fundingAt: bigint | null = null;
  /** Funding moved under the position, so its payment, which the model cannot see, settles on a later call. */
  private fundingMoved = false;
  /** The cycle's position was opened and closed: the market goes back to cross. */
  private traded = true;
  private started = false;
  /** False after a round that failed: what the program holds is then unknown, and is read again without a check. */
  private inStep = false;
  private waitNoted = false;

  constructor(
    private readonly chain: IsolatedChain,
    private readonly options: IsolatedTraderOptions,
  ) {}

  /** One round: the seat read back and checked, then one action. */
  async tick(): Promise<void> {
    try {
      const market = await this.chain.market();
      if (!market.isolatedOpen) return this.waitForGate();
      this.waitNoted = false;
      if (!this.started) {
        await this.startClean(market);
        this.started = true;
        return;
      }
      const seat = await this.chain.seat();
      if (this.inStep) this.check(seat, market);
      else this.adopt(seat);
      this.inStep = true;
      await this.act(market, seat);
    } catch (error) {
      this.inStep = false;
      throw error;
    }
  }

  private waitForGate(): void {
    if (this.waitNoted) return;
    this.waitNoted = true;
    this.options.report(
      `${this.options.name}: the exchange keeps isolated margin closed, so the trader waits for its gate`,
    );
  }

  private async act(market: IsolatedMarket, seat: IsolatedSeat): Promise<void> {
    if (!seat.isolated) {
      if (seat.base !== 0n) return this.close(market, seat);
      return this.switchTo(true);
    }
    if (seat.base !== 0n) {
      const roll = this.options.random.next();
      if (roll < ADD_CHANCE) return this.addMargin(seat);
      if (roll < ADD_CHANCE + REMOVE_CHANCE) return this.takeMargin(market, seat);
      return this.close(market, seat);
    }
    if (seat.bucket < 0n) return this.moveIn(-seat.bucket);
    if (this.traded) return this.switchTo(false);
    const size = smallOrderSize(market);
    const needed = bucketFor(market, size);
    if (seat.bucket < needed) return this.moveIn(needed - seat.bucket, seat.collateral);
    return this.open(market, size);
  }

  /** Closes any position a previous run left, then holds what the program shows. */
  private async startClean(market: IsolatedMarket): Promise<void> {
    const seat = await this.chain.seat();
    if (seat.base !== 0n) await this.closeLots(market, seat.base);
    this.adopt(await this.chain.seat());
    this.traded = true;
    this.inStep = true;
  }

  private adopt(seat: IsolatedSeat): void {
    this.isolated = seat.isolated;
    this.bucket = seat.bucket;
    const total = seat.collateral + seat.bucket + seat.quote;
    this.ledger = seat.base === 0n || this.ledger !== null ? total : null;
    if (seat.base === 0n) {
      this.fundingAt = null;
      this.fundingMoved = false;
    }
  }

  private check(seat: IsolatedSeat, market: IsolatedMarket): void {
    const failures: string[] = [];
    if (seat.isolated !== this.isolated) {
      failures.push(
        `the market reads as ${marginName(seat.isolated)} margin, though the trader left it in ${marginName(this.isolated)} margin`,
      );
    }
    if (this.fundingAt !== null && market.fundingIndex !== this.fundingAt) {
      this.fundingMoved = true;
    }
    if (!this.fundingMoved) {
      if (this.bucket !== null && seat.isolated && seat.bucket !== this.bucket) {
        failures.push(`the bucket reads ${seat.bucket}, and its model holds ${this.bucket}`);
      }
      const total = seat.collateral + seat.bucket + seat.quote;
      if (this.ledger !== null && total !== this.ledger) {
        failures.push(
          `collateral, the bucket and the position's quote come to ${total}, and what was paid in less the fees and the fills' flows to ${this.ledger}`,
        );
      } else if (this.ledger !== null && seat.base === 0n) {
        this.options.count("reconciled", 1);
      }
    }
    if (this.fundingMoved) this.ledger = null;
    this.fail(failures);
    this.adopt(seat);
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

  private async switchTo(isolated: boolean): Promise<void> {
    const switched = await this.chain.setMode(isolated);
    if ("refused" in switched) {
      return this.refused(`put the market in ${marginName(isolated)} margin`, switched.refused);
    }
    this.options.count("switched", 1);
    this.isolated = isolated;
    this.bucket = 0n;
    this.traded = false;
  }

  /** Moves `amount` into the bucket, when collateral holds it. */
  private async moveIn(amount: bigint, collateral?: bigint): Promise<void> {
    if (collateral !== undefined && collateral < amount) {
      return this.refused(
        `move ${amount} into the bucket`,
        `the seat holds ${collateral} of collateral`,
      );
    }
    const moved = await this.chain.move(amount);
    if ("refused" in moved) return this.refused(`move ${amount} into the bucket`, moved.refused);
    this.options.count("movedIn", 1);
    await this.movedTo(amount, moved.cash);
  }

  /** The bucket after a move of `amount` that ran, checked against its model unless funding moved under it. */
  private async movedTo(amount: bigint, cash: bigint): Promise<void> {
    const expected = this.bucket === null ? null : this.bucket + amount;
    if (expected !== null && cash !== expected && !this.fundingMoved) {
      const { fundingIndex } = await this.chain.market();
      if (this.fundingAt !== null && fundingIndex !== this.fundingAt) {
        this.fundingMoved = true;
        this.ledger = null;
      } else {
        this.fail([
          `the move of ${amount} left the bucket at ${cash}, and its model at ${expected}`,
        ]);
      }
    }
    this.bucket = cash;
  }

  private async addMargin(seat: IsolatedSeat): Promise<void> {
    const percent = BigInt(
      this.options.random.nextInt(ADD_SHARE_PERCENT.least, ADD_SHARE_PERCENT.most),
    );
    const amount = maxBigInt(1n, (maxBigInt(seat.bucket, 0n) * percent) / 100n);
    if (seat.collateral < amount) return;
    await this.moveIn(amount);
  }

  /**
   * Asks to take out more than the program allows, which it must refuse, then takes out half of
   * what it allows. The ask above is beyond what a move of the mark the trader's way could free.
   */
  private async takeMargin(market: IsolatedMarket, seat: IsolatedSeat): Promise<void> {
    const cushion = (absBigInt(seat.base) * market.mark * OVERDRAW_CUSHION_BPS) / BPS_PER_WHOLE;
    const above = minBigInt(seat.removable + cushion, maxBigInt(seat.bucket, 0n)) + 1n;
    const tried = await this.chain.move(-above);
    if ("refused" in tried) {
      if (tried.bucketShort) this.options.count("overdrawRefused", 1);
      else this.refused(`take ${above} out of the bucket`, tried.refused);
    } else {
      this.fail([
        `a move of ${above} out of the bucket landed, above the ${seat.removable} the program allows`,
      ]);
      this.bucket = tried.cash;
      return;
    }
    const allowed = seat.removable / 2n;
    if (allowed < 1n) return;
    const moved = await this.chain.move(-allowed);
    if ("refused" in moved) {
      return this.refused(`take ${allowed} out of the bucket`, moved.refused);
    }
    this.options.count("movedOut", 1);
    await this.movedTo(-allowed, moved.cash);
  }

  private async open(market: IsolatedMarket, size: bigint): Promise<void> {
    if (market.mark <= 0n) return;
    const side = this.options.random.nextBool() ? "buy" : "sell";
    this.fundingAt = market.fundingIndex;
    const { filled } = await placeWithFollowUps(
      size,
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

  /** Closes the position with orders that only reduce it; a bucket left flat gives its cash back to collateral. */
  private async close(market: IsolatedMarket, seat: IsolatedSeat): Promise<void> {
    const before = this.bucket;
    const flow = await this.closeLots(market, seat.base);
    if (!seat.isolated) return;
    if (flow.filled !== absBigInt(seat.base)) {
      this.bucket = null;
      return;
    }
    this.traded = true;
    if (before === null) return;
    const cash = before + seat.quote + flow.net;
    this.bucket = cash > 0n ? 0n : cash;
  }

  /** What the closing fills came to: the lots, and their flow less their fees. */
  private async closeLots(
    market: IsolatedMarket,
    position: bigint,
  ): Promise<{ filled: bigint; net: bigint }> {
    const side = position > 0n ? "sell" : "buy";
    let net = 0n;
    const { filled } = await placeWithFollowUps(
      absBigInt(position),
      async (lots) => {
        const placed = await this.chain.place({
          side,
          price: worstPrice(market, side),
          size: lots,
          reduceOnly: true,
        });
        net += flowOf(placed, side);
        return this.filled(placed, side, "close the position");
      },
      (placed) => placed,
    );
    return { filled, net };
  }

  /** Books one try of an order into the model: its flow into the ledger, its fee out of the bucket in isolated margin. */
  private filled(placed: TakerPlaced, side: "buy" | "sell", what: string): TakerPlaced {
    if (placed.refused) this.refused(what, placed.refused);
    if (this.ledger !== null) this.ledger += flowOf(placed, side);
    if (this.isolated && this.bucket !== null) this.bucket -= placed.fee;
    return placed;
  }
}

/** What the bucket holds before the trader opens `size` lots: a few times their initial margin at the mark. */
const bucketFor = (market: IsolatedMarket, size: bigint): bigint =>
  ceilDiv(size * market.mark * BigInt(market.imBps) * BUCKET_MARGINS, BPS_PER_WHOLE);
