import { SCALE, absBigInt, maxBigInt, minBigInt } from "../src/engine/money.js";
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
const MAX_ORDERS = 56;

interface FakeMarket {
  price: bigint;
  fresh: boolean;
  session: SessionState;
  tickSize: bigint;
  lotSize: bigint;
  maxOrderNotional: bigint;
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

/**
 * The program as the maker sees it, in memory. A shared order is accepted without a margin check;
 * a fill is clipped so that after it the account still meets initial margin on all its positions,
 * unless the fill only cuts a position. A fill clipped to zero removes the order. Nothing fills
 * at all unless the price of the order's market and of every market held is fresh, and in a
 * closed session only the part of a fill that cuts a position goes through.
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
        tickSize: 10_000n,
        lotSize: 100n,
        maxOrderNotional: 200n * SCALE,
      });
    });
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
          tickSize: market.tickSize,
          lotSize: market.lotSize,
          maxOrderNotional: market.maxOrderNotional,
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
    const reason =
      forced >= 0 ? this.refuseNext.splice(forced, 1)[0]!.reason : this.refusalOf(request);
    if (reason !== null) {
      this.refusals.push({ marketId: request.marketId, reason });
      return Promise.resolve({ accepted: false, reason });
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
    const requested = minBigInt(wanted ?? order.size, order.size);
    const reducible = this.reducibleBy(order.marketId, order.side);
    let allowed = this.allFresh(order.marketId) ? requested : 0n;
    if (market.session === "closed") allowed = minBigInt(allowed, reducible);
    const filled = allowed <= reducible ? allowed : this.clipped(order, reducible, allowed);
    if (filled > 0n) this.apply(order.marketId, order.side, filled, order.price);
    const left = order.size - filled;
    if (filled === 0n || left < market.lotSize) this.orders.delete(orderId);
    else this.orders.set(orderId, { ...order, size: left });
    return filled;
  }

  private clipped(order: RestingOrder, reducible: bigint, allowed: bigint): bigint {
    const lot = this.markets.get(order.marketId)!.lotSize;
    let low = reducible - (reducible % lot);
    let high = allowed - (allowed % lot);
    while (low < high) {
      const middle = low + ((high - low + lot) / (2n * lot)) * lot;
      if (this.meetsInitialMargin(order, middle)) low = middle;
      else high = middle - lot;
    }
    return low;
  }

  private meetsInitialMargin(order: RestingOrder, size: bigint): boolean {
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

  private refusalOf(request: SharedOrderRequest): RefusalReason | null {
    const market = this.markets.get(request.marketId);
    if (!market) return "unknown-market";
    if (!this.allFresh(request.marketId)) return "stale-price";
    const reducing = request.size <= this.reducibleBy(request.marketId, request.side);
    if (market.session === "closed" && !reducing) return "closed-session";
    if ((request.size * request.price) / SCALE > market.maxOrderNotional) return "show-cap";
    if (request.price % market.tickSize !== 0n || request.size % market.lotSize !== 0n) {
      return "bad-grid";
    }
    return this.orders.size >= MAX_ORDERS ? "order-limit" : null;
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
