import type { SessionState } from "./sessions.js";

/**
 * What the house maker needs from the exchange program's shared-budget layout, as plain data. The
 * on-chain client implements it; tests use an in-memory fake. Amounts are nUSD with 6 decimals,
 * prices nUSD per unit, sizes units scaled by 10^6, like everywhere else in this service.
 */

export interface ProgramMarketView {
  marketId: number;
  /** The latest price, or null where none has ever been read. */
  price: bigint | null;
  /** How old that price is, or null where it has no age. */
  priceAgeMs: number | null;
  /** The program's own verdict: false means quotes here are refused, and fill at zero. */
  fresh: boolean;
  session: SessionState;
  /**
   * Set while the program takes no new order here for a reason other than the session: the market
   * or the exchange is paused or reduce-only, or the quote guard has tripped. The text says which.
   */
  refusedBecause: string | null;
  /** How long ago the session last opened, or null where it never changed. */
  sinceOpenMs: number | null;
  tickSize: bigint;
  lotSize: bigint;
  /** The least size of one order, and the size the program margin-checks a new order with. */
  minSize: bigint;
  /** The most notional one order may show: price times size, nothing rounded. */
  maxOrderNotional: bigint;
  /** The least notional one order may show. */
  minOrderNotional: bigint;
  /** The most orders the seat may have resting in this market. */
  maxOpenOrders: number;
  initialMarginBps: number;
  maintenanceMarginBps: number;
}

export interface ProgramPosition {
  marketId: number;
  /** Signed: positive long, negative short. */
  size: bigint;
}

export interface RestingOrder {
  orderId: string;
  marketId: number;
  side: "buy" | "sell";
  price: bigint;
  /** What is still unfilled. */
  size: bigint;
}

export interface ProgramAccountView {
  /** Collateral plus unrealised profit and loss at the current prices. */
  equity: bigint;
  positions: ProgramPosition[];
  orders: RestingOrder[];
}

export interface SharedOrderRequest {
  marketId: number;
  side: "buy" | "sell";
  price: bigint;
  size: bigint;
}

export type RefusalReason =
  | "stale-price"
  | "closed-session"
  | "show-cap"
  | "bad-grid"
  | "order-limit"
  | "unknown-market"
  | "rejected";

export type PlaceResult =
  { accepted: true; orderId: string } | { accepted: false; reason: RefusalReason; detail?: string };

export interface ProgramAdapter {
  readMarkets(): Promise<ProgramMarketView[]>;
  readAccount(): Promise<ProgramAccountView>;
  /** Rests a post-only order under the shared budget. A refusal is a result; a failed call throws. */
  placeSharedPostOnly(request: SharedOrderRequest): Promise<PlaceResult>;
  cancel(marketId: number, orderId: string): Promise<void>;
  cancelAll(marketId: number): Promise<void>;
}
