import { programMakerConfigOf, type ProgramMakerConfig } from "../src/config/program-maker.js";
import { SCALE } from "../src/engine/money.js";
import type { ProgramAccountView, ProgramMarketView } from "../src/markets/program-adapter.js";
import { planProgramQuotes, type ProgramPlan } from "../src/markets/program-plan.js";
import { FakeProgram } from "./program-fake.js";

export const usd = (amount: number): bigint => BigInt(Math.round(amount * 1_000_000));

/** SOL, BTC, ETH, HYPE, NVDA, TSLA, AAPL, GME, S&P 500, gold, silver. */
export const PRICES: readonly bigint[] = [
  150, 60_000, 3_000, 40, 120, 250, 200, 25, 600, 2_400, 30,
].map(usd);

export const testConfig = (overrides: Partial<ProgramMakerConfig> = {}): ProgramMakerConfig => ({
  ...programMakerConfigOf({
    HOUSE_MAKER_PROGRAM_LAYOUT: true,
    HOUSE_MAKER_PROGRAM_BUDGET_NUSD: 600n * SCALE,
    HOUSE_MAKER_PROGRAM_TOTAL_LIMIT_NUSD: 1_200n * SCALE,
    HOUSE_MAKER_PROGRAM_SAFETY_BPS: 1_000,
  }),
  ...overrides,
});

export const freshProgram = (collateral = 600): FakeProgram =>
  new FakeProgram(usd(collateral), PRICES);

export const planOf = async (
  program: FakeProgram,
  config: ProgramMakerConfig = testConfig(),
  extra: { pulled?: Set<number>; volatilityBps?: Map<number, number> } = {},
): Promise<ProgramPlan> => {
  const markets: ProgramMarketView[] = await program.readMarkets();
  const account: ProgramAccountView = await program.readAccount();
  return planProgramQuotes({
    config,
    markets,
    account,
    volatilityBps: extra.volatilityBps ?? new Map(),
    pulled: extra.pulled ?? new Set(),
  });
};

/** The most notional the positions reach if every planned order of one side fills, markets worst way at once. */
export const worstCaseNotional = (program: FakeProgram, plan: ProgramPlan): bigint => {
  let total = 0n;
  for (const [marketId, market] of program.markets) {
    const position = program.positionOf(marketId);
    const mine = plan.orders.filter((order) => order.marketId === marketId);
    const bought = mine.filter((o) => o.side === "buy").reduce((s, o) => s + o.size, 0n);
    const sold = mine.filter((o) => o.side === "sell").reduce((s, o) => s + o.size, 0n);
    const up = position + bought;
    const down = position - sold;
    const worst = (up < 0n ? -up : up) > (down < 0n ? -down : down) ? up : down;
    total += ((worst < 0n ? -worst : worst) * market.price) / SCALE;
  }
  return total;
};

export const sizeSum = (plan: ProgramPlan, marketId: number, side: "buy" | "sell"): bigint =>
  plan.orders
    .filter((order) => order.marketId === marketId && order.side === side)
    .reduce((sum, order) => sum + order.size, 0n);
