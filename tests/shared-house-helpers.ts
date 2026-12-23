import { houseSeatTraderKey } from "../src/bots/bot-traders.js";
import { HouseMaker } from "../src/bots/house-maker.js";
import type { MakerSafety, Plan } from "../src/bots/maker-safety.js";
import { SharedHouse } from "../src/bots/shared-quoting.js";
import { ManualClock } from "../src/engine/clock.js";
import type { MarketConfig } from "../src/engine/markets.js";
import { MemoryVenue } from "../src/engine/memory-venue.js";
import { SCALE, absBigInt, roundDownToStep, roundUpToStep } from "../src/engine/money.js";
import type { MarketId, TraderState, Venue } from "../src/engine/types.js";
import { MARKET_CATALOGUE, type Market } from "../src/markets/catalogue.js";
import { MIN_ORDER_NOTIONAL } from "../src/markets/catalogue.js";
import { DEFAULT_GLOBAL_SETTINGS, MAX_RESTING_ORDERS } from "../src/markets/quote-plan.js";
import { dollars } from "./helpers.js";

/** Prices of the same order as the real ones, by catalogue symbol. */
export const REFERENCE_PRICES: Record<string, number> = {
  SOL: 130,
  BTC: 90_000,
  ETH: 3_000,
  HYPE: 25,
  NVDA: 180,
  TSLA: 450,
  AAPL: 270,
  GME: 25,
  SPYx: 680,
  XAU: 4_300,
  XAG: 65,
};

const LEVELS = 3;
const LEVEL_NOTIONAL_USD = 40;
const POSITION_LIMIT_USD = 150;
const SEAT_USD = 600;

export const configOf = (market: Market): MarketConfig => ({
  id: market.trading.marketId,
  kind: "perp",
  base: market.trading.base,
  quote: "nUSD",
  tickSize: market.trading.tickSize,
  lotSize: market.trading.lotSize,
  initialMarginBps: market.trading.initialMarginBps,
  maintenanceMarginBps: market.trading.maintenanceMarginBps,
  liquidationPenaltyBps: market.trading.liquidationPenaltyBps,
  takerFeeBps: market.trading.takerFeeBps,
  maxStalePriceMs: market.trading.maxStalePriceMs,
});

/** A venue whose cancel of the named markets fails while `failing` holds them. */
export const failingCancels =
  (failing: Set<string>) =>
  (venue: Venue): Venue =>
    new Proxy(venue, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (property === "cancelAll") {
          return async (trader: string, market: string) => {
            if (failing.has(market)) throw new Error("the cancel was not answered");
            return (value as Venue["cancelAll"]).call(target, trader, market);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

export type Verdict = "quote" | "closed" | "stood-down" | "no-reference";

/** Which catalogue markets stop trading when the stock and metals sessions close. */
export const closesWithSessions = (market: Market): boolean =>
  market.assetClass === "stock" || market.assetClass === "metal";

export interface House {
  clock: ManualClock;
  memory: MemoryVenue;
  /** The venue as the makers see it: the markets carry the catalogue's position caps. */
  venue: Venue;
  house: SharedHouse;
  makers: HouseMaker[];
  markets: readonly Market[];
  configs: readonly MarketConfig[];
  verdicts: Map<MarketId, Verdict>;
  extraSpread: Map<MarketId, number>;
  errors: { market: MarketId; error: unknown }[];
  price(symbol: string, usd: number): Promise<void>;
  publishAll(): Promise<void>;
  /** One cycle at the next second. */
  cycle(): Promise<void>;
  seat(): Promise<TraderState>;
  hit(market: MarketId, side: "buy" | "sell", notionalUsd: number): Promise<void>;
  capOf(market: MarketId): bigint;
}

const stubSafety = (
  id: MarketId,
  verdicts: Map<MarketId, Verdict>,
  extraSpread: Map<MarketId, number>,
  centreOf: () => bigint,
): MakerSafety =>
  ({
    assess: async (): Promise<Plan> => {
      const verdict = verdicts.get(id) ?? "quote";
      if (verdict === "stood-down") return { action: "stop" };
      if (verdict === "closed") {
        return { action: "pull", reason: "the market is closed", marketClosed: true };
      }
      if (verdict === "no-reference") return { action: "pull", reason: "no reference price" };
      return {
        action: "quote",
        centre: centreOf(),
        extraSpreadBps: extraSpread.get(id) ?? 0,
        reduceOnly: false,
      };
    },
    alert: () => {},
    notice: () => {},
    requoteSucceeded: () => {},
    ladderResting: () => {},
    ladderAbandoned: () => {},
    unrunLaddersRepeated: () => {},
    mayGrow: () => true,
    stopFor: async () => {},
  }) as unknown as MakerSafety;

export interface HouseOptions {
  seatUsd?: number;
  markets?: readonly Market[];
  /** Wraps the venue the makers and the coordinator use, to make calls fail. */
  wrap?: (venue: Venue) => Venue;
}

/** Eleven (or the given) catalogue markets on the memory venue, one seat of `seatUsd`, a manual clock and prices a test sets. */
export const buildHouse = async (options: HouseOptions = {}): Promise<House> => {
  const markets = options.markets ?? MARKET_CATALOGUE;
  const configs = markets.map(configOf);
  const clock = new ManualClock(1_000_000);
  const memory = new MemoryVenue({ markets: configs, clock, seatMarketSlots: configs.length });
  const prices = new Map<MarketId, bigint>();
  const capOf = (id: MarketId): bigint => {
    const market = markets.find((entry) => entry.trading.marketId === id)!;
    return market.trading.positionCapLots * market.trading.lotSize;
  };
  const withCaps: Venue = new Proxy(memory, {
    get(target, property, receiver) {
      if (property !== "markets") {
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async () =>
        (await target.markets()).map((info) => ({ ...info, positionCap: capOf(info.id) }));
    },
  });
  const venue = options.wrap ? options.wrap(withCaps) : withCaps;
  const verdicts = new Map<MarketId, Verdict>();
  const extraSpread = new Map<MarketId, number>();
  const errors: House["errors"] = [];
  const house = new SharedHouse({
    trader: houseSeatTraderKey,
    quoteToken: "nUSD",
    seatFloat: dollars(options.seatUsd ?? SEAT_USD),
    settings: DEFAULT_GLOBAL_SETTINGS,
    onError: (market, error) => errors.push({ market, error }),
    onRecovered: () => {},
  });
  const makers = configs.map((config, at) => {
    const level = roundUpToStep(
      (dollars(LEVEL_NOTIONAL_USD) * SCALE) / dollars(REFERENCE_PRICES[markets[at]!.symbol]!),
      config.lotSize,
    );
    return new HouseMaker({
      market: config.id,
      kind: "perp",
      baseToken: config.base,
      quoteToken: "nUSD",
      levels: LEVELS,
      spreadBps: 15,
      levelStepBps: 5,
      baseSizePerLevel: level,
      requoteThresholdBps: 12,
      requoteIntervalMs: 10_000,
      positionLimitNotional: dollars(POSITION_LIMIT_USD),
      maxSkewBps: 20,
      lotSize: config.lotSize,
      startingQuoteBalance: 0n,
      startingBaseBalance: 0n,
      clock,
      cancelDeadlineMs: 500,
      safety: stubSafety(config.id, verdicts, extraSpread, () => prices.get(config.id) ?? 0n),
      shared: house,
    });
  });
  for (const maker of makers) {
    await maker.ensureOpen(venue);
    house.add(maker);
  }
  await memory.openTrader("taker");
  await memory.deposit("taker", "nUSD", dollars(100_000_000));
  const publish = async (id: MarketId, price: bigint): Promise<void> => {
    const tick = configs.find((config) => config.id === id)!.tickSize;
    const onTick = roundDownToStep(price, tick);
    prices.set(id, onTick);
    await memory.publishPrice(id, onTick, clock.nowMs());
  };
  const state: House = {
    clock,
    memory,
    venue,
    house,
    makers,
    markets,
    configs,
    verdicts,
    extraSpread,
    errors,
    capOf,
    price: async (symbol, usd) => {
      const market = markets.find((entry) => entry.symbol === symbol)!;
      await publish(market.trading.marketId, dollars(usd));
    },
    publishAll: async () => {
      for (const market of markets) {
        const current = prices.get(market.trading.marketId);
        await publish(
          market.trading.marketId,
          current ?? dollars(REFERENCE_PRICES[market.symbol] ?? 100),
        );
      }
    },
    cycle: async () => {
      clock.advance(1_000);
      for (const market of markets) {
        const id = market.trading.marketId;
        await publish(id, prices.get(id) ?? dollars(REFERENCE_PRICES[market.symbol] ?? 100));
      }
      await house.cycle(venue);
    },
    seat: () => memory.traderState(houseSeatTraderKey),
    hit: async (market, side, notionalUsd) => {
      const info = (await memory.markets()).find((entry) => entry.id === market)!;
      const mark = info.markPrice!;
      const wanted = (dollars(notionalUsd) * SCALE) / mark;
      const size = roundDownToStep(wanted, info.lotSize);
      const bound =
        side === "sell"
          ? roundDownToStep(mark / 2n, info.tickSize)
          : roundUpToStep(mark * 2n, info.tickSize);
      await memory.placeOrder("taker", { market, side, type: "ioc", price: bound, size });
    },
  };
  await state.publishAll();
  return state;
};

const MINIMUM_NOTIONAL = MIN_ORDER_NOTIONAL;

/**
 * What the venue holds against the four limits, worked out from the seat and the markets alone: the
 * order count, the worst case over every market at once against the seat's equity times its
 * leverage, each market's position cap and limit, and the grid and minimum of every order. An empty
 * list is a seat inside all of them. `stale` are markets whose old orders could not be cancelled this
 * cycle: they stand as they were placed, so a position that moved since is not held against them.
 */
export const breachesOf = async (
  house: House,
  stale: ReadonlySet<string> = new Set(),
): Promise<string[]> => {
  const seat = await house.seat();
  const infos = await house.venue.markets();
  const breaches: string[] = [];
  if (seat.openOrders.length > MAX_RESTING_ORDERS) {
    breaches.push(`${seat.openOrders.length} orders rest`);
  }
  const leverage = Math.min(...infos.map((info) => info.maxLeverage));
  const capacity = seat.equity > 0n ? seat.equity * BigInt(leverage) : 0n;
  let worst = 0n;
  let held = 0n;
  for (const info of infos) {
    const own = seat.openOrders.filter((order) => order.market === info.id);
    const position = seat.positions[info.id]?.size ?? 0n;
    const sum = (side: "buy" | "sell"): bigint =>
      own.filter((order) => order.side === side).reduce((s, order) => s + order.remainingSize, 0n);
    const bids = sum("buy");
    const asks = sum("sell");
    const mark = info.markPrice!;
    const reach = (p: bigint): bigint => (absBigInt(p) * mark) / SCALE;
    worst +=
      reach(position + bids) > reach(position - asks)
        ? reach(position + bids)
        : reach(position - asks);
    held += reach(position);
    const cap = house.capOf(info.id);
    const long = position > 0n ? position : 0n;
    const short = position < 0n ? -position : 0n;
    const limit = dollars(POSITION_LIMIT_USD);
    if (!stale.has(info.id)) {
      if (long + bids > cap && bids > 0n) breaches.push(`${info.id} bids pass the cap`);
      if (short + asks > cap && asks > 0n) breaches.push(`${info.id} asks pass the cap`);
      for (const after of [position + bids, position - asks]) {
        if (absBigInt(after) > absBigInt(position) && reach(after) > limit) {
          breaches.push(`${info.id} inventory passes the limit`);
        }
      }
    }
    for (const order of own) {
      if (order.price === null || order.price % info.tickSize !== 0n) {
        breaches.push(`${info.id} order off the tick`);
      }
      if (order.remainingSize % info.lotSize !== 0n) breaches.push(`${info.id} order off the lot`);
      if (order.price !== null && (order.size * order.price) / SCALE < MINIMUM_NOTIONAL) {
        breaches.push(`${info.id} order under the minimum notional`);
      }
    }
  }
  if (worst > (capacity > held ? capacity : held)) {
    breaches.push(`worst case ${worst} passes capacity ${capacity}`);
  }
  return breaches;
};

/** The house orders on the venue by market, counted per side. */
export const restingBy = async (
  house: House,
): Promise<Map<MarketId, { buy: number; sell: number }>> => {
  const seat = await house.seat();
  const counts = new Map<MarketId, { buy: number; sell: number }>();
  for (const order of seat.openOrders) {
    const entry = counts.get(order.market) ?? { buy: 0, sell: 0 };
    entry[order.side] += 1;
    counts.set(order.market, entry);
  }
  return counts;
};
