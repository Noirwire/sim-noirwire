import { SCALE, absBigInt, maxBigInt, minBigInt } from "../src/engine/money.js";
import { MIN_ORDER_NOTIONAL } from "../src/markets/catalogue.js";
import type {
  PlaceResult,
  ProgramAccountView,
  ProgramAdapter,
  ProgramMarketView,
  RefusalReason,
  RestingOrder,
  SharedOrderRequest,
} from "../src/markets/program-adapter.js";
import type { SessionState } from "../src/markets/sessions.js";

const BPS = 10_000n;

interface FakeMarket {
  price: bigint;
  fresh: boolean;
  session: SessionState;
  sinceOpenMs: number | null;
  refusedBecause: string | null;
  tickSize: bigint;
  lotSize: bigint;
  minSize: bigint;
  maxOrderNotional: bigint;
  minOrderNotional: bigint;
  maxOpenOrders: number;
}

interface FakePosition {
  size: bigint;
  entry: bigint;
}

export interface FakeCall {
  kind: "place" | "cancel" | "cancelAll";
  marketId: number;
}

export const INITIAL_MARGIN_BPS = 2_000;
export const MAINTENANCE_MARGIN_BPS = 1_000;
export const MAX_OPEN_ORDERS = 32;

/**
 * The program as the maker sees it, in memory, with the program's rules for a shared order:
 *
 * - Placement is refused in a session that is not open, above the show cap (exactly: price times
 *   size against the cap, nothing rounded), off the tick or the lot or under the least size or
 *   the least notional,
 *   while the order's own market has no fresh price, at the market's own open order limit, and
 *   when a fill of one lot at the order's price would leave the account short of initial margin.
 * - A fill is the largest size up to what the taker wants after which the account still meets
 *   initial margin on all its positions, a fill that cuts a position included. What is allowed is
 *   one range of sizes, so a small fill can be refused where a larger one that reaches flat is not.
 * - Any fill ends the order: what is left is cancelled. A fill clipped to nothing removes it.
 * - Nothing fills while the price of the order's market or of any market held is not fresh, and
 *   the order is removed.
 * - In a session that is not open a fill only cuts the position, and an order that cannot cut it
 *   is passed over and stays.
 */
export class FakeProgram implements ProgramAdapter {
  readonly markets = new Map<number, FakeMarket>();
  readonly positions = new Map<number, FakePosition>();
  readonly orders = new Map<string, RestingOrder>();
  readonly calls: FakeCall[] = [];
  /** Markets `readMarkets` leaves out, as when the client cannot read them. */
  readonly unread = new Set<number>();
  /** What a placement is refused with next, in place of the program's own checks, for tests of the loop. */
  readonly refuseNext: { marketId: number; reason: RefusalReason }[] = [];
  readonly failNext: { kind: FakeCall["kind"]; marketId: number }[] = [];
  /** Placements the program would have refused, as the maker should never provoke them. */
  readonly refusals: { marketId: number; reason: RefusalReason }[] = [];
  private cash: bigint;
  private nextId = 1;

  constructor(collateral: bigint, prices: readonly bigint[]) {
    this.cash = collateral;
    prices.forEach((price, marketId) => {
      this.markets.set(marketId, {
        price,
        fresh: true,
        session: "open",
        sinceOpenMs: null,
        refusedBecause: null,
        tickSize: 10_000n,
        lotSize: 100n,
        minSize: 100n,
        maxOrderNotional: 200n * SCALE,
        minOrderNotional: MIN_ORDER_NOTIONAL,
        maxOpenOrders: MAX_OPEN_ORDERS,
      });
    });
  }

  /** Moves the seat's collateral by `amount`, as a deposit or a loss outside the maker's own fills would. */
  credit(amount: bigint): void {
    this.cash += amount;
  }

  equity(): bigint {
    let total = this.cash;
    for (const [marketId, position] of this.positions) {
      total += this.pnlOf(marketId, position);
    }
    return total;
  }

  initialMargin(): bigint {
    return this.marginOf(INITIAL_MARGIN_BPS);
  }

  maintenanceMargin(): bigint {
    return this.marginOf(MAINTENANCE_MARGIN_BPS);
  }

  positionOf(marketId: number): bigint {
    return this.positions.get(marketId)?.size ?? 0n;
  }

  notionalOf(marketId: number): bigint {
    return (absBigInt(this.positionOf(marketId)) * this.markets.get(marketId)!.price) / SCALE;
  }

  readMarkets(): Promise<ProgramMarketView[]> {
    return Promise.resolve(
      [...this.markets]
        .filter(([marketId]) => !this.unread.has(marketId))
        .map(([marketId, market]) => ({
          marketId,
          price: market.price,
          priceAgeMs: market.fresh ? 100 : 60_000,
          fresh: market.fresh,
          session: market.session,
          refusedBecause: market.refusedBecause,
          sinceOpenMs: market.sinceOpenMs,
          tickSize: market.tickSize,
          lotSize: market.lotSize,
          minSize: market.minSize,
          maxOrderNotional: market.maxOrderNotional,
          minOrderNotional: market.minOrderNotional,
          maxOpenOrders: market.maxOpenOrders,
          initialMarginBps: INITIAL_MARGIN_BPS,
          maintenanceMarginBps: MAINTENANCE_MARGIN_BPS,
        })),
    );
  }

  readAccount(): Promise<ProgramAccountView> {
    return Promise.resolve({
      equity: this.equity(),
      positions: [...this.positions]
        .filter(([, position]) => position.size !== 0n)
        .map(([marketId, position]) => ({ marketId, size: position.size })),
      orders: [...this.orders.values()].map((order) => ({ ...order })),
    });
  }

  placeSharedPostOnly(request: SharedOrderRequest): Promise<PlaceResult> {
    this.calls.push({ kind: "place", marketId: request.marketId });
    this.throwIfFailing("place", request.marketId);
    const forced = this.refuseNext.findIndex((entry) => entry.marketId === request.marketId);
    const refusal =
      forced >= 0
        ? { reason: this.refuseNext.splice(forced, 1)[0]!.reason }
        : this.refusalOf(request);
    if (refusal !== null) {
      this.refusals.push({ marketId: request.marketId, reason: refusal.reason });
      return Promise.resolve({ accepted: false, ...refusal });
    }
    const orderId = `o${this.nextId++}`;
    this.orders.set(orderId, { orderId, ...request });
    return Promise.resolve({ accepted: true, orderId });
  }

  cancel(marketId: number, orderId: string): Promise<void> {
    this.calls.push({ kind: "cancel", marketId });
    this.throwIfFailing("cancel", marketId);
    this.orders.delete(orderId);
    return Promise.resolve();
  }

  cancelAll(marketId: number): Promise<void> {
    this.calls.push({ kind: "cancelAll", marketId });
    this.throwIfFailing("cancelAll", marketId);
    for (const [orderId, order] of this.orders) {
      if (order.marketId === marketId) this.orders.delete(orderId);
    }
    return Promise.resolve();
  }

  /** Whether the price of this market and of every market held is fresh. */
  allFresh(marketId: number): boolean {
    const held = [...this.positions].filter(([, position]) => position.size !== 0n);
    return [marketId, ...held.map(([id]) => id)].every((id) => this.markets.get(id)?.fresh);
  }

  /** Fills up to `wanted` of an order, clipped as the program clips; returns what filled. */
  fill(orderId: string, wanted?: bigint): bigint {
    const order = this.orders.get(orderId);
    if (!order) return 0n;
    const market = this.markets.get(order.marketId)!;
    let most = minBigInt(wanted ?? order.size, order.size);
    if (market.session !== "open") {
      const room = this.reducibleBy(order.marketId, order.side);
      if (room === 0n) return 0n;
      most = minBigInt(most, room);
    }
    most -= most % market.lotSize;
    if (most === 0n) return 0n;
    const filled = this.allFresh(order.marketId) ? this.clipped(order, most) : 0n;
    if (filled > 0n) this.apply(order.marketId, order.side, filled, order.price);
    this.orders.delete(orderId);
    return filled;
  }

  /**
   * The largest size up to `most` after which initial margin holds. Equity moves in a straight
   * line with the size and the margin is convex in it, so the sizes that hold are one range and the
   * best of them is at one lot, at flat or at `most`.
   */
  private clipped(order: RestingOrder, most: bigint): bigint {
    if (this.meetsInitialMargin(order, most)) return most;
    const lot = this.markets.get(order.marketId)!.lotSize;
    const flat = this.reducibleBy(order.marketId, order.side);
    const atFlat = minBigInt(maxBigInt(flat - (flat % lot), lot), most);
    const start = [lot, atFlat].find((size) => this.meetsInitialMargin(order, size));
    if (start === undefined) return 0n;
    let low = start;
    let high = most - lot;
    while (low < high) {
      const middle = low + ((high - low + lot) / (2n * lot)) * lot;
      if (this.meetsInitialMargin(order, middle)) low = middle;
      else high = middle - lot;
    }
    return low;
  }

  private meetsInitialMargin(order: SharedOrderRequest, size: bigint): boolean {
    const before = new Map([...this.positions].map(([id, position]) => [id, { ...position }]));
    const cash = this.cash;
    this.apply(order.marketId, order.side, size, order.price);
    const fine = this.equity() >= this.initialMargin();
    this.positions.clear();
    for (const [id, position] of before) this.positions.set(id, position);
    this.cash = cash;
    return fine;
  }

  private apply(marketId: number, side: "buy" | "sell", size: bigint, price: bigint): void {
    const position = this.positions.get(marketId) ?? { size: 0n, entry: price };
    const signed = side === "buy" ? size : -size;
    const same = position.size === 0n || position.size > 0n === signed > 0n;
    if (same) {
      const held = absBigInt(position.size);
      position.entry = (held * position.entry + size * price) / (held + size);
      position.size += signed;
    } else {
      const closing = minBigInt(size, absBigInt(position.size));
      const direction = position.size > 0n ? 1n : -1n;
      this.cash += (direction * closing * (price - position.entry)) / SCALE;
      position.size += signed;
      if (absBigInt(signed) > closing) position.entry = price;
    }
    this.positions.set(marketId, position);
  }

  private reducibleBy(marketId: number, side: "buy" | "sell"): bigint {
    const held = this.positionOf(marketId);
    return side === "buy" ? maxBigInt(-held, 0n) : maxBigInt(held, 0n);
  }

  private pnlOf(marketId: number, position: FakePosition): bigint {
    return (position.size * (this.markets.get(marketId)!.price - position.entry)) / SCALE;
  }

  private marginOf(bps: bigint | number): bigint {
    let total = 0n;
    for (const marketId of this.positions.keys()) {
      total += (this.notionalOf(marketId) * BigInt(bps)) / BPS;
    }
    return total;
  }

  private refusalOf(
    request: SharedOrderRequest,
  ): { reason: RefusalReason; detail?: string } | null {
    const market = this.markets.get(request.marketId);
    if (!market) return { reason: "unknown-market" };
    if (market.session !== "open") return { reason: "closed-session" };
    if (market.refusedBecause !== null)
      return { reason: "rejected", detail: market.refusedBecause };
    if (request.size * request.price > market.maxOrderNotional * SCALE)
      return { reason: "show-cap" };
    const offGrid =
      request.price % market.tickSize !== 0n ||
      request.size % market.lotSize !== 0n ||
      request.size < market.minSize ||
      request.size * request.price < market.minOrderNotional * SCALE;
    if (offGrid) return { reason: "bad-grid" };
    if (!market.fresh) return { reason: "stale-price" };
    const resting = [...this.orders.values()].filter(
      (order) => order.marketId === request.marketId,
    ).length;
    if (resting >= market.maxOpenOrders) return { reason: "order-limit" };
    if (!this.meetsInitialMargin(request, maxBigInt(market.minSize, market.lotSize))) {
      return { reason: "rejected", detail: "InsufficientMargin" };
    }
    return null;
  }

  private throwIfFailing(kind: FakeCall["kind"], marketId: number): void {
    const at = this.failNext.findIndex(
      (entry) => entry.kind === kind && entry.marketId === marketId,
    );
    if (at >= 0) {
      this.failNext.splice(at, 1);
      throw new Error(`${kind} failed in market ${marketId}`);
    }
  }
}
