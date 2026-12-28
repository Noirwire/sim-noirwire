import {
  BPS_PER_WHOLE,
  ceilDiv,
  maxBigInt,
  roundDownToStep,
  roundUpToStep,
} from "../engine/money.js";
import { placeWithFollowUps } from "../engine/venue-orders.js";

/** A market as a bot that takes liquidity sizes and prices its orders, in the program's units. */
export interface TakerMarket {
  mark: bigint;
  tick: bigint;
  minSize: bigint;
  minNotional: bigint;
}

/** An order that fills what it can at once and keeps nothing resting. */
export interface TakerOrder {
  side: "buy" | "sell";
  /** The worst price it fills at. */
  price: bigint;
  size: bigint;
  reduceOnly: boolean;
}

export interface TakerPlaced {
  filled: bigint;
  /** What the fills came to at their prices, in collateral atoms. */
  notional: bigint;
  fee: bigint;
  /** The program cut it at a limit, and the rest may be sent again. */
  cut: boolean;
  /** Why it did not run, when it did not. */
  refused?: string;
}

const SIZE_ROOM_PERCENT = 125n;
/** How far past the mark a taker's order may fill. */
const WORST_PRICE_BPS = 100n;

/** `least` with room over it, so an order sized by it still clears the market's minimum when a price moves. */
export const withSizeRoom = (least: bigint): bigint => ceilDiv(least * SIZE_ROOM_PERCENT, 100n);

/** An order a little over the market's smallest, by size and by notional at the mark. */
export const smallOrderSize = (market: TakerMarket): bigint =>
  withSizeRoom(maxBigInt(market.minSize, ceilDiv(market.minNotional, maxBigInt(market.mark, 1n))));

/** The worst price an order on `side` fills at: a little past the mark, on the market's tick. */
export const worstPrice = (market: TakerMarket, side: "buy" | "sell"): bigint => {
  const buying = side === "buy";
  const bps = buying ? BPS_PER_WHOLE + WORST_PRICE_BPS : BPS_PER_WHOLE - WORST_PRICE_BPS;
  const price = (market.mark * bps) / BPS_PER_WHOLE;
  return buying ? roundUpToStep(price, market.tick) : roundDownToStep(price, market.tick);
};

/** What a try of an order moved into collateral and the position's quote together: the fills' flow less the fee. */
export const flowOf = (placed: TakerPlaced, side: "buy" | "sell"): bigint =>
  (side === "sell" ? placed.notional : -placed.notional) - placed.fee;

/** Sends `order` at the market's worst price, and the lots it left again while the program cuts it; `booked` sees every try. The lots filled. */
export const takeWithFollowUps = async (
  chain: { place(order: TakerOrder): Promise<TakerPlaced> },
  market: TakerMarket,
  order: Omit<TakerOrder, "price">,
  booked: (placed: TakerPlaced) => void,
): Promise<bigint> => {
  const { filled } = await placeWithFollowUps(
    order.size,
    async (size) => {
      const placed = await chain.place({ ...order, size, price: worstPrice(market, order.side) });
      booked(placed);
      return placed;
    },
    (placed) => placed,
  );
  return filled;
};
