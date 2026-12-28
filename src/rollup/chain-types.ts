/**
 * What the program adapter hands to the rest of this service: plain values in
 * the program's own units (a price in quote atoms per lot, a size in lots),
 * with nothing of the client package's types in them.
 */
import type { ExitOrder, ExitSet } from "../bots/exit-book.js";

export type ChainSide = "buy" | "sell";
export type ChainOrderType = "limit" | "postOnly" | "ioc" | "market";
export type ChainMarketStatus = "active" | "paused" | "reduceOnly" | "windingDown";
/** Only `dislocated` stops orders; `settling` follows a dislocation and takes them again. */
export type ChainOracleHealth = "healthy" | "dislocated" | "settling";

export interface ChainMarket {
  marketId: number;
  kind: "perp" | "spot";
  tick: bigint;
  baseLot: bigint;
  minNotional: bigint;
  bandBps: number;
  initialMarginBps: number;
  maxMoveBps: number;
  maxPriceAgeSeconds: number;
  fundingIntervalSeconds: number;
  baseToken: number;
  quoteToken: number;
  /**
   * In lots, on a perpetual: the most one seat may reach on one side, its
   * position on that side, its open orders there and the new order together.
   */
  positionCap: bigint;
  status: ChainMarketStatus;
  oracleHealth: ChainOracleHealth;
}

/** Which layout the exchange's accounts are on: each refuses the other's calls to open, fund and re-key a seat. */
export type ChainLayout = "current" | "next";

/** The exchange-wide state every order on every market depends on. */
export interface ChainExchange {
  paused: boolean;
  /**
   * Unix seconds until which the USDC guard lets a perpetual take orders that
   * add exposure; null when no USDC source is bound, which a test network's
   * build lets pass and a mainnet build does not, so it is left to the program.
   */
  quoteGuardOkUntilSeconds: number | null;
  /** The most seats the program opens in one UTC day, whoever asks the gate. */
  maxSeatsPerDay: number;
  /** The trader seats the exchange's ledger can hold; null until the exchange is live on the current layout. */
  seatCapacity: number | null;
  /** The layout whose calls open and fund a user's seat. */
  layout: ChainLayout;
}

export interface PublicAddresses {
  exchange: string;
  stats: string;
  market: string;
  tape: string;
  priceFeed: string;
}

export interface ChainPrice {
  price: bigint;
  publishTimeSeconds: number;
}

export interface ChainFill {
  sequence: bigint;
  price: bigint;
  size: bigint;
  timeSeconds: number;
  takerSide: ChainSide;
  makerReceipt: Uint8Array;
  takerReceipt: Uint8Array;
}

export interface ChainTape {
  lastSequence: bigint;
  /** Newest first, as the tape account holds them. */
  fills: ChainFill[];
}

export interface ChainStats {
  orders: bigint;
  fills: bigint;
  /** Per market id. */
  openInterest: bigint[];
}

export interface ChainOrder {
  side: ChainSide;
  type: ChainOrderType;
  price: bigint;
  size: bigint;
  reduceOnly: boolean;
  secret: Uint8Array;
  /** Unix seconds after which a resting remainder is void; none when absent. */
  restingExpirySeconds?: number;
  /** Take profits and stop losses sent with the order, on what it opens: the next layout only. */
  exits?: ExitOrder[];
}

/**
 * `invalid`: refused before signing, by the market's public settings.
 * `failed`: the transaction landed and the program refused it; nothing changed.
 * `expired`: no result showed before the order's expiry.
 */
export type PlaceStatus =
  "filled" | "rested" | "cancelled" | "refused" | "expired" | "invalid" | "failed" | "unknown";

/** The program cancels an order's remainder after it has filled the most resting orders one order may, or walked past the most it may skip. */
export type PlaceCut = "fillLimit" | "walkLimit";

export interface PlaceOutcome {
  status: PlaceStatus;
  /** Only with `cancelled`: the limit the program cut the order at. The order ran as the program meant it to, and the rest may be sent again. */
  cutAt?: PlaceCut;
  filled: bigint;
  /** What the fills came to at their prices, in collateral atoms, and the fee the order paid. Only when something filled. */
  filledNotional?: bigint;
  fee?: bigint;
  rested: bigint;
  /** The sequence number the program gave the resting remainder, which a cancel names it by. Only when something rests. */
  orderSeq?: bigint;
  /** From the send to the result showing in the trader's private view, as the client timed it. */
  sendToResultMs: number;
  /** One entry per exit the order carried, in the order given, when the view still held them all. */
  exits?: ExitSet[];
  reason?: string;
  /** Only with `failed`: the program's error number (6000 and up, as it reports them), when it gave one. */
  programError?: number;
  /**
   * Only with `unknown`: the client stopped waiting while the order could
   * still run. Resolves, once the rollup's clock is past the order's expiry
   * at the latest, to what became of it: executed after all, or `expired`.
   * The trader sends nothing else until then.
   */
  settled?: Promise<PlaceOutcome>;
}

/** Whether the program executed the order and counted it, whatever became of it. */
export const executed = (outcome: PlaceOutcome): boolean =>
  !["expired", "invalid", "failed", "unknown"].includes(outcome.status);

export interface SeatView {
  seat: number;
  collateral: bigint;
  /** Per token index. */
  spot: { available: bigint; locked: bigint }[];
  /** The seat's tagged slots: one entry per market it holds a position or orders on. Empty while the view holds no seat. */
  perp: { marketId: number; base: bigint; quote: bigint }[];
  ordersMarketId: number;
  orders: { side: ChainSide; price: bigint; remaining: bigint; sequence: bigint }[];
}

/** Why a range liquidation ended before its last seat. */
export type SweepStop =
  "stalePrice" | "liquidatorMarginInsufficient" | "liquidatorSlotsFull" | "unrecognised";

/** What one call of the range liquidation did. `nextSeat` is where the sweep stopped, or the end of the range. */
export interface RangeLiquidation {
  taken: number;
  nextSeat: number;
  stopped: SweepStop | null;
}

/** The seats a range liquidation looks at: `count` consecutive ones from `start`. */
export interface SeatRange {
  start: number;
  count: number;
}

export type DepositTarget = "collateral" | { spotToken: number };

/**
 * Where a trader's four live order keys sit in their derivation, and which retired keys are still
 * cooling before they may be used again, as `[index, readyAtMs]`. `coolingFloor` is `[below,
 * readyAtMs]`: every index under `below` that is not live waits until `readyAtMs`. It holds no secret.
 */
export interface KeyCheckpoint {
  indices: number[];
  nextIndex: number;
  cooling?: [number, number][];
  coolingFloor?: [number, number];
  /** While it is in the future the keys have no history and no instruction is signed. */
  recoveringUntil?: number;
}

export type Unsubscribe = () => Promise<void>;
