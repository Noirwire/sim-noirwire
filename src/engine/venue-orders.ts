import type { Fill, NewOrder, PlaceResult, TraderKey, Venue } from "./types.js";

export const rejectedOrder = (
  orderId: string,
  tag: bigint,
  order: NewOrder,
  reason: string,
): PlaceResult => ({
  orderId,
  tag,
  status: "rejected",
  filledSize: 0n,
  remainingSize: order.size,
  reason,
});

/** The reason of an order refused before it was handed on because its expiry was too near: nothing was sent. */
export const ORDER_EXPIRY_TOO_NEAR =
  "the order's expiry is already past or within a second, so nothing was sent";

/** The name a venue gives the refusal of an order from a trader that holds no seat. The program's own is `NotSeated` (6155). */
export const NOT_SEATED = "NotSeated";

/** Whether `reason` is a venue telling that the trader holds no seat: a deposit takes one. */
export const isNotSeated = (reason: string | undefined): boolean =>
  (reason ?? "").includes(NOT_SEATED);

/** The name a venue gives the refusal of an order that needs a fifth market on a seat. The program's own is `SlotsFull` (93). */
export const SLOTS_FULL = "SlotsFull";

/** The name a venue gives the refusal of an order worth less than its market's minimum. The program's own is `NotionalTooSmall` (6036). */
export const NOTIONAL_TOO_SMALL = "NotionalTooSmall";

/** An order the venue proves did not run, for a cause that passes by itself: shown as rejected, flagged as such. */
export const unrunOrder = (
  orderId: string,
  tag: bigint,
  order: NewOrder,
  reason: string,
): PlaceResult => ({ ...rejectedOrder(orderId, tag, order, reason), didNotRun: true });

/** An order that failed after it may have been sent: shown as rejected, flagged as not known to be. */
export const unknownOrder = (
  orderId: string,
  tag: bigint,
  order: NewOrder,
  reason: string,
): PlaceResult => ({ ...rejectedOrder(orderId, tag, order, reason), outcomeUnknown: true });

/**
 * How many more orders follow one the program cut at a limit. The program fills at most eight
 * resting orders in one order, so a sweep of a deep book takes a few.
 */
export const ORDER_FOLLOW_UPS = 4;

/** What one try of an order did: how much it filled, and whether the program cut it at a limit. */
interface OrderTry {
  filled: bigint;
  cut: boolean;
}

/**
 * Places `size` through `place`, then the rest again, up to `ORDER_FOLLOW_UPS` more times, for as
 * long as each try was cut at a limit with something filled so far and something still left. The
 * last try, how much all of them filled together, and whether any followed the first.
 */
export const placeWithFollowUps = async <T>(
  size: bigint,
  place: (size: bigint) => Promise<T>,
  tryOf: (placed: T) => OrderTry,
): Promise<{ last: T; filled: bigint; followedUp: boolean }> => {
  let last = await place(size);
  let { filled, cut } = tryOf(last);
  let followUps = 0;
  while (followUps < ORDER_FOLLOW_UPS && cut && filled > 0n && filled < size) {
    last = await place(size - filled);
    const next = tryOf(last);
    filled += next.filled;
    cut = next.cut;
    followUps += 1;
  }
  return { last, filled, followedUp: followUps > 0 };
};

/** `venue` with its orders placed through `placeOrder`, and everything else untouched. */
export const placingOrdersThrough = (venue: Venue, placeOrder: Venue["placeOrder"]): Venue => ({
  markets: () => venue.markets(),
  publishPrice: (market, price, publishedAtMs) => venue.publishPrice(market, price, publishedAtMs),
  openTrader: (trader) => venue.openTrader(trader),
  deposit: (trader, token, amount) => venue.deposit(trader, token, amount),
  placeOrder,
  cancelAll: (trader, market) => venue.cancelAll(trader, market),
  ...(venue.cancelOrder
    ? { cancelOrder: (trader, market, orderId) => venue.cancelOrder!(trader, market, orderId) }
    : {}),
  traderState: (trader) => venue.traderState(trader),
  updateFunding: (market) => venue.updateFunding(market),
  liquidate: (liquidator, target, market) => venue.liquidate(liquidator, target, market),
  unsettledPlaces: (trader) => venue.unsettledPlaces?.(trader) ?? 0,
  onFill: (listener) => venue.onFill(listener),
});

/**
 * Places an order and returns the fills it produced. A fill names no trader,
 * so whoever places an order is the only one who can say whose its fills
 * are. The in-memory venue emits them inside the call, before the result
 * comes back, which is why the listener is in place before the order is sent.
 */
export const placeOrderWithItsFills = async (
  venue: Venue,
  trader: TraderKey,
  order: NewOrder,
): Promise<{ result: PlaceResult; fills: Fill[] }> => {
  const fills: Fill[] = [];
  const unsubscribe = venue.onFill((fill) => fills.push(fill));
  try {
    return { result: await venue.placeOrder(trader, order), fills };
  } finally {
    unsubscribe();
  }
};
