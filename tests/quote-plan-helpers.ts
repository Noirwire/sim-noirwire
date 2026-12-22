import { SCALE, absBigInt } from "../src/engine/money.js";
import {
  DEFAULT_MARKET_SETTINGS,
  type MakerAccount,
  type MarketInput,
  type MarketPlan,
  type PlannedQuote,
  type SidePlan,
} from "../src/markets/quote-plan.js";

export const usdc = (amount: number): bigint => BigInt(Math.round(amount * 1_000_000));

export const MAKER: MakerAccount = { equity: usdc(600), maxLeverage: 5 };

export const marketInput = (
  marketId: number,
  overrides: Partial<MarketInput> = {},
): MarketInput => ({
  marketId,
  markPrice: usdc(100),
  priceAgeMs: 1_000,
  session: "open",
  position: 0n,
  volatilityBps: 0,
  sinceOpenMs: null,
  tickSize: usdc(0.01),
  lotSize: usdc(0.001),
  stopped: false,
  settings: DEFAULT_MARKET_SETTINGS,
  ...overrides,
});

export const elevenMarkets = (overrides: Partial<MarketInput> = {}): MarketInput[] =>
  Array.from({ length: 11 }, (_, id) => marketInput(id, overrides));

export const planOf = (plans: readonly MarketPlan[], marketId: number): MarketPlan => {
  const found = plans.find((plan) => plan.marketId === marketId);
  if (!found) throw new Error(`no plan for market ${marketId}`);
  return found;
};

export const quotesOf = (side: SidePlan): PlannedQuote[] => ("quotes" in side ? side.quotes : []);

export const sizeOf = (side: SidePlan): bigint =>
  quotesOf(side).reduce((sum, quote) => sum + quote.size, 0n);

export const ordersIn = (plans: readonly MarketPlan[]): number =>
  plans.reduce((sum, plan) => sum + quotesOf(plan.bid).length + quotesOf(plan.ask).length, 0);

export const notionalAtMark = (units: bigint, mark: bigint): bigint => (units * mark) / SCALE;

export const exposureOf = (markets: readonly MarketInput[]): bigint =>
  markets.reduce(
    (sum, market) => sum + notionalAtMark(absBigInt(market.position), market.markPrice),
    0n,
  );

export const plainJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    typeof item === "bigint" ? item.toString() : item,
  );

/** A small seeded generator, so a failing case can be replayed. */
export const seededRandom = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
};
