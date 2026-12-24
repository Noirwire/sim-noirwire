import { SCALE } from "../engine/money.js";
import { MAKER_LIMITS } from "../bots/maker-limits.js";
import { MARKET_CATALOGUE } from "../markets/catalogue.js";
import type { Backoff } from "../scheduling/backoff.js";

/** What the house maker may do in one market of the shared-budget layout. Amounts are nUSD notional. */
export interface ProgramMarketLimits {
  marketId: number;
  symbol: string;
  baseHalfSpreadBps: number;
  levels: number;
  /** What one side shows in all, split equally across its levels. */
  sizePerSide: bigint;
  /** The most the maker holds here, at the price. */
  maxPosition: bigint;
}

export interface ProgramMakerConfig {
  /** What the seat is funded with: backs every market at once. */
  budget: bigint;
  /** The share of equity kept free above initial margin when every quote has filled the worst way. */
  safetyMarginFraction: number;
  /** The most the positions of all markets hold together, at the prices. */
  totalInventoryLimit: bigint;
  /** The most placements and cancels one round makes. */
  maxWritesPerRound: number;
  /** A resting ladder stays while each order is this near the plan, in bps of the price. */
  requoteThresholdBps: number;
  /** A resting order stays while it is no larger than the plan and no more than this much smaller, in bps. */
  sizeToleranceBps: number;
  maxPriceAgeMs: number;
  refusalBackoff: Backoff;
  markets: ProgramMarketLimits[];
}

export interface ProgramMakerSwitches {
  HOUSE_MAKER_PROGRAM_LAYOUT: boolean;
  HOUSE_MAKER_PROGRAM_BUDGET_NUSD: bigint;
  HOUSE_MAKER_PROGRAM_TOTAL_LIMIT_NUSD: bigint;
  HOUSE_MAKER_PROGRAM_SAFETY_BPS: number;
}

/** The worst initial margin of any market: it fixes the leverage the budget is held to. */
const INITIAL_MARGIN_BPS = 2_000;

export const programLeverage = (initialMarginBps: number = INITIAL_MARGIN_BPS): number =>
  10_000 / initialMarginBps;

/** Per market: spread in bps, side size and position limit in nUSD, in the order of the market ids. */
const MARKET_TABLE: readonly (readonly [number, number, number])[] = [
  [15, 100, 300],
  [15, 100, 300],
  [15, 100, 300],
  [25, 60, 150],
  [25, 60, 150],
  [25, 60, 150],
  [25, 60, 150],
  [40, 40, 100],
  [20, 80, 200],
  [20, 80, 200],
  [25, 40, 100],
];

const LEVELS = 3;

export const programMakerConfigOf = (switches: ProgramMakerSwitches): ProgramMakerConfig => ({
  budget: switches.HOUSE_MAKER_PROGRAM_BUDGET_NUSD,
  safetyMarginFraction: switches.HOUSE_MAKER_PROGRAM_SAFETY_BPS / 10_000,
  totalInventoryLimit: switches.HOUSE_MAKER_PROGRAM_TOTAL_LIMIT_NUSD,
  maxWritesPerRound: 24,
  requoteThresholdBps: 12,
  sizeToleranceBps: 1_000,
  maxPriceAgeMs: 10_000,
  refusalBackoff: { baseMs: 5_000, maxMs: 120_000 },
  markets: MARKET_CATALOGUE.map((market, at) => {
    const [baseHalfSpreadBps, side, limit] = MARKET_TABLE[at] ?? [0, 0, 0];
    return {
      marketId: market.id,
      symbol: market.symbol,
      baseHalfSpreadBps,
      levels: LEVELS,
      sizePerSide: BigInt(side) * SCALE,
      maxPosition: BigInt(limit) * SCALE,
    };
  }),
});

const EXPECTED_MARKETS = 11;

/** Everything wrong with the settings, each as a plain sentence. Empty when they can run. */
export const programMakerProblems = (config: ProgramMakerConfig): string[] => {
  const problems: string[] = [];
  if (config.budget <= 0n) problems.push("HOUSE_MAKER_PROGRAM_BUDGET_NUSD must be above zero.");
  if (config.safetyMarginFraction < 0.05 || config.safetyMarginFraction > 0.5) {
    problems.push("HOUSE_MAKER_PROGRAM_SAFETY_BPS must be between 500 and 5000.");
  }
  const kept = BigInt(Math.round((1 - config.safetyMarginFraction) * 1_000));
  const reachable = (config.budget * kept * BigInt(programLeverage())) / 1_000n;
  if (config.totalInventoryLimit <= 0n) {
    problems.push("HOUSE_MAKER_PROGRAM_TOTAL_LIMIT_NUSD must be above zero.");
  } else if (config.totalInventoryLimit > reachable) {
    problems.push(
      `HOUSE_MAKER_PROGRAM_TOTAL_LIMIT_NUSD is above what the budget carries at 5x with its safety margin (${reachable / SCALE} nUSD).`,
    );
  }
  const ids = config.markets.map((market) => market.marketId);
  const wanted = Array.from({ length: EXPECTED_MARKETS }, (_, id) => id);
  if (ids.length !== wanted.length || wanted.some((id, at) => ids[at] !== id)) {
    problems.push(`The markets must be ids 0 to ${EXPECTED_MARKETS - 1}, each once, in order.`);
  }
  for (const market of config.markets) {
    const name = `Market ${market.marketId} (${market.symbol})`;
    if (!Number.isInteger(market.levels) || market.levels < 1 || market.levels > 5) {
      problems.push(`${name}: levels must be a whole number from 1 to 5.`);
    }
    if (market.sizePerSide <= 0n) problems.push(`${name}: sizePerSide must be above zero.`);
    if (market.maxPosition <= 0n) problems.push(`${name}: maxPosition must be above zero.`);
    if (market.baseHalfSpreadBps < MAKER_LIMITS.minHalfSpreadBps) {
      problems.push(
        `${name}: baseHalfSpreadBps must be at least ${MAKER_LIMITS.minHalfSpreadBps}.`,
      );
    }
  }
  const mostLevels = Math.max(...config.markets.map((market) => market.levels), 1);
  if (config.maxWritesPerRound < 2 * mostLevels + 1) {
    problems.push(
      `maxWritesPerRound must be at least ${2 * mostLevels + 1}: one market's cancel and both ladders.`,
    );
  }
  return problems;
};

export const assertProgramMakerConfig = (config: ProgramMakerConfig): void => {
  const problems = programMakerProblems(config);
  if (problems.length > 0) {
    throw new Error(
      `HOUSE_MAKER_PROGRAM_LAYOUT=1 cannot start. What to fix:\n${problems.map((line) => `- ${line}`).join("\n")}`,
    );
  }
};
