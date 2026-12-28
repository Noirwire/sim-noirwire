/**
 * What the shared-budget layout of the exchange program shows and takes, in the program's own
 * units: prices in quote atoms per lot, sizes in lots, times in seconds on the rollup's clock. The
 * client over the order book package implements it; `ChainProgramAdapter` turns it into the
 * maker's units. Nothing here imports the package.
 */

export interface ChainMarketReading {
  marketId: number;
  /** Base atoms per lot, and the decimals of the base token: together they fix the units. */
  baseLot: bigint;
  baseDecimals: number;
  tick: bigint;
  minSize: bigint;
  minNotional: bigint;
  maxOpenOrders: number;
  imBps: number;
  mmBps: number;
  maxPriceAgeSeconds: number;
  /** The mark the margin checks use, 0 while there is none. */
  mark: bigint;
  publishTimeSeconds: number;
  oracleHealthy: boolean;
  status: "active" | "paused" | "reduceOnly" | "windingDown";
  session: "open" | "closed";
  /** When the stored session last changed, in seconds, or 0 when it never did. */
  sessionChangedAtSeconds: number;
  fundingIndex: bigint;
}

export interface ChainPositionReading {
  marketId: number;
  base: bigint;
  quote: bigint;
  fundingCheckpoint: bigint;
}

export interface ChainOrderReading {
  marketId: number;
  orderSeq: bigint;
  side: "buy" | "sell";
  price: bigint;
  remaining: bigint;
}

export interface ChainReading {
  /** The rollup's clock. Every freshness test of the program is made against it. */
  nowSeconds: number;
  exchangePaused: boolean;
  /** Whether the quote token guard lets new risk open. */
  quoteGuardOk: boolean;
  /** The most notional of one shared order, from the seat's budget. */
  showCap: bigint;
  /** The markets the maker quotes, and any other the seat holds a position on, which the program values too. */
  markets: ChainMarketReading[];
  collateral: bigint;
  positions: ChainPositionReading[];
  orders: ChainOrderReading[];
}

export type ChainPlacement =
  | { kind: "rested"; orderSeq: bigint }
  /** The program refused the transaction with this error number. */
  | { kind: "refused"; code: number | null; detail: string }
  /** The order would have matched a resting order, which a post-only order never does. */
  | { kind: "would-match" };

export interface ProgramChain {
  /** The markets, the seat and its resting orders, as of now. Throws when the chain cannot be read. */
  read(): Promise<ChainReading>;
  /** Places a post-only shared order. Throws when the outcome is not known. */
  placeShared(request: {
    marketId: number;
    side: "buy" | "sell";
    price: bigint;
    size: bigint;
  }): Promise<ChainPlacement>;
  cancel(marketId: number, orderSeq: bigint): Promise<void>;
  cancelAll(marketId: number): Promise<void>;
}
