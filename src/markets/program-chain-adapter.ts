import type {
  PlaceResult,
  ProgramAccountView,
  ProgramAdapter,
  ProgramMarketView,
  RefusalReason,
  SharedOrderRequest,
} from "./program-adapter.js";
import type { ChainMarketReading, ChainReading, ProgramChain } from "./program-chain.js";
import {
  type MarketUnits,
  marketUnits,
  toChainPrice,
  toChainSize,
  toSimPrice,
  toSimSize,
} from "../rollup/units.js";

const MS_PER_SECOND = 1_000;

/** The program's error numbers for the refusals the maker tells apart; any other is "rejected". */
const REFUSAL_BY_CODE: Readonly<Record<number, RefusalReason>> = {
  6038: "stale-price",
  6039: "stale-price",
  6220: "closed-session",
  6031: "closed-session",
  6032: "closed-session",
  6263: "show-cap",
  6034: "bad-grid",
  6035: "bad-grid",
  6036: "bad-grid",
  6040: "order-limit",
};

export const refusalReasonOf = (code: number | null): RefusalReason =>
  (code === null ? undefined : REFUSAL_BY_CODE[code]) ?? "rejected";

/** The program's own test of a mark's age: from zero up to the market's limit, on the rollup's clock. */
export const markIsFresh = (
  publishTimeSeconds: number,
  maxAgeSeconds: number,
  nowSeconds: number,
): boolean => {
  const age = nowSeconds - publishTimeSeconds;
  return age >= 0 && age <= maxAgeSeconds;
};

const refusedBecause = (reading: ChainReading, market: ChainMarketReading): string | null => {
  if (reading.exchangePaused) return "the exchange is paused";
  if (!reading.quoteGuardOk) return "the quote guard has tripped, so no new risk opens";
  if (market.status === "windingDown") return "the market is winding down";
  if (market.status === "paused") return "the market is paused";
  if (market.status === "reduceOnly") return "the market takes reduce-only orders alone";
  return null;
};

/** `fresh` is the test of a mark that may act: there is one, its feed is healthy and it is no older than the market allows. */
const viewOf = (
  reading: ChainReading,
  market: ChainMarketReading,
  units: MarketUnits,
): ProgramMarketView => {
  const age = reading.nowSeconds - market.publishTimeSeconds;
  const sinceChange = reading.nowSeconds - market.sessionChangedAtSeconds;
  return {
    marketId: market.marketId,
    price: market.mark > 0n ? toSimPrice(units, market.mark) : null,
    priceAgeMs: market.mark > 0n && age >= 0 ? age * MS_PER_SECOND : null,
    fresh:
      market.mark > 0n &&
      market.oracleHealthy &&
      markIsFresh(market.publishTimeSeconds, market.maxPriceAgeSeconds, reading.nowSeconds),
    session: market.session,
    refusedBecause: refusedBecause(reading, market),
    sinceOpenMs:
      market.session === "open" && market.sessionChangedAtSeconds > 0 && sinceChange >= 0
        ? sinceChange * MS_PER_SECOND
        : null,
    tickSize: toSimPrice(units, market.tick),
    lotSize: toSimSize(units, 1n),
    minSize: toSimSize(units, market.minSize),
    maxOrderNotional: reading.showCap,
    minOrderNotional: market.minNotional,
    maxOpenOrders: market.maxOpenOrders,
    initialMarginBps: market.imBps,
    maintenanceMarginBps: market.mmBps,
  };
};

/**
 * The seat's equity as the program counts it: collateral, plus each position valued at its
 * market's mark with its realised quote, less the funding it has not paid yet.
 */
export const equityOf = (reading: ChainReading): bigint => {
  const marketOf = new Map(reading.markets.map((market) => [market.marketId, market]));
  return reading.positions.reduce((total, position) => {
    const market = marketOf.get(position.marketId);
    if (!market || position.base === 0n) return total;
    const unpaid = position.base * (market.fundingIndex - position.fundingCheckpoint);
    return total + position.base * market.mark + position.quote - unpaid;
  }, reading.collateral);
};

/** A market whose lot does not divide a base unit cannot be put in this service's units: it is left out. */
const unitsByMarket = (reading: ChainReading): Map<number, MarketUnits> => {
  const units = new Map<number, MarketUnits>();
  for (const market of reading.markets) {
    try {
      units.set(market.marketId, marketUnits(market.baseLot, market.baseDecimals));
    } catch {
      continue;
    }
  }
  return units;
};

/**
 * The adapter over the chain's plain readings. A round reads the markets first and the account from
 * the same reading, so the prices, the positions and the orders it plans from are one instant.
 */
export class ChainProgramAdapter implements ProgramAdapter {
  private reading: Promise<ChainReading> | null = null;
  private units = new Map<number, MarketUnits>();

  constructor(private readonly chain: ProgramChain) {}

  async readMarkets(): Promise<ProgramMarketView[]> {
    const pending = this.chain.read();
    this.reading = pending;
    const reading = await pending;
    this.units = unitsByMarket(reading);
    return reading.markets.flatMap((market) => {
      const units = this.units.get(market.marketId);
      return units ? [viewOf(reading, market, units)] : [];
    });
  }

  async readAccount(): Promise<ProgramAccountView> {
    const reading = await (this.reading ?? this.chain.read());
    this.reading = null;
    const units = unitsByMarket(reading);
    return {
      equity: equityOf(reading),
      positions: reading.positions.flatMap((position) => {
        const own = units.get(position.marketId);
        return own && position.base !== 0n
          ? [{ marketId: position.marketId, size: toSimSize(own, position.base) }]
          : [];
      }),
      orders: reading.orders.flatMap((order) => {
        const own = units.get(order.marketId);
        return own
          ? [
              {
                orderId: order.orderSeq.toString(),
                marketId: order.marketId,
                side: order.side,
                price: toSimPrice(own, order.price),
                size: toSimSize(own, order.remaining),
              },
            ]
          : [];
      }),
    };
  }

  async placeSharedPostOnly(request: SharedOrderRequest): Promise<PlaceResult> {
    const units = this.units.get(request.marketId);
    if (!units) return { accepted: false, reason: "unknown-market" };
    const price = toChainPrice(units, request.price);
    const size = toChainSize(units, request.size);
    if (price === null || size === null) return { accepted: false, reason: "bad-grid" };
    const placed = await this.chain.placeShared({
      marketId: request.marketId,
      side: request.side,
      price,
      size,
    });
    if (placed.kind === "rested") return { accepted: true, orderId: placed.orderSeq.toString() };
    if (placed.kind === "would-match") {
      return { accepted: false, reason: "rejected", detail: "it would match a resting order" };
    }
    return { accepted: false, reason: refusalReasonOf(placed.code), detail: placed.detail };
  }

  cancel(marketId: number, orderId: string): Promise<void> {
    return this.chain.cancel(marketId, BigInt(orderId));
  }

  cancelAll(marketId: number): Promise<void> {
    return this.chain.cancelAll(marketId);
  }
}
