import { houseSeatTraderKey } from "../bots/bot-traders.js";
import { ExitTrader } from "../bots/exit-trader.js";
import { healthPing } from "../bots/health-ping.js";
import { IsolatedTrader } from "../bots/isolated-trader.js";
import { LossStopLatch, lossStopPath } from "../bots/loss-stop-latch.js";
import { MakerControl, controlPath } from "../bots/maker-control.js";
import { ProgramMaker, type RoundReport } from "../bots/program-maker.js";
import { SeededRandom } from "../bots/rng.js";
import { VaultDepositor } from "../bots/vault-depositor.js";
import { Withdrawer } from "../bots/withdrawer.js";
import { type Config } from "../config/config.js";
import { type ProgramMakerConfig } from "../config/program-maker.js";
import { systemClock } from "../engine/clock.js";
import { ChainProgramAdapter } from "../markets/program-chain-adapter.js";
import { every } from "../scheduling/repeating.js";
import type { BotProblems, OpenedBots } from "./bots.js";
import type { VenueWiring } from "./venue-wiring.js";

const OTHER_BOTS =
  "NOISE_TAKERS_ENABLED, LIQUIDATOR_ENABLED and HEDGE_ENABLED belong to the per-market makers, so set them to 0.";

/** The settings that cannot run beside the program layout, or null when none of them is set. */
const clashWithOtherBots = (config: Config): string | null =>
  config.NOISE_TAKERS_ENABLED || config.LIQUIDATOR_ENABLED || config.HEDGE_ENABLED
    ? OTHER_BOTS
    : null;

/**
 * Opens the house seat on the shared-budget layout and returns what runs the program maker: one
 * round per tick, the kill switch and the health ping read the way the per-market makers read them,
 * and a loop for each exit trader, isolated trader, withdrawer and vault depositor. It refuses to
 * start, naming the admin step, while the exchange is not ready for the seat.
 */
export const openProgramBots = async (
  config: Config,
  wiring: VenueWiring,
  problems: BotProblems,
  programConfig: ProgramMakerConfig,
): Promise<OpenedBots> => {
  const refused = clashWithOtherBots(config);
  if (refused) throw new Error(`HOUSE_MAKER_PROGRAM_LAYOUT=1 cannot start: ${refused}`);
  if (!wiring.houseProgram) {
    throw new Error(
      "HOUSE_MAKER_PROGRAM_LAYOUT=1 runs only on the rollup venue: the in-memory venue has no shared-budget layout.",
    );
  }
  await wiring.venue.openTrader(houseSeatTraderKey);
  await wiring.venue.deposit(houseSeatTraderKey, "nUSD", programConfig.budget);
  await wiring.afterMakersOpen();
  const house = await wiring.houseProgram();
  const missing = await house.problems();
  if (missing.length > 0) {
    throw new Error(`HOUSE_MAKER_PROGRAM_LAYOUT=1 cannot start: ${missing.join(" ")}`);
  }

  const control = new MakerControl(controlPath(config.DATA_DIR));
  const afterGoodRound = config.HEALTHCHECK_URL
    ? healthPing(config.HEALTHCHECK_URL, problems)
    : undefined;
  const maker = new ProgramMaker(
    new ChainProgramAdapter(house.chain),
    programConfig,
    (line) => problems.onError(line, null),
    () => systemClock.nowMs(),
    {
      mode: async () => (await control.read())?.mode ?? "run",
      afterGoodRound,
      lossStop: new LossStopLatch(lossStopPath(config.DATA_DIR)),
    },
  );

  const report = (line: string) => problems.onError(line, null);
  const exitTraders = ((await wiring.exitTraders?.()) ?? []).map((seat, at) => ({
    key: seat.key,
    trader: new ExitTrader(seat.chain, {
      name: seat.key,
      random: new SeededRandom(at + 1),
      count: seat.count,
      report,
    }),
  }));
  const isolatedTraders = ((await wiring.isolatedTraders?.()) ?? []).map((seat, at) => ({
    key: seat.key,
    trader: new IsolatedTrader(seat.chain, {
      name: seat.key,
      random: new SeededRandom(at + 1),
      count: seat.count,
      report,
    }),
  }));
  const withdrawers = ((await wiring.withdrawers?.()) ?? []).map((seat, at) => ({
    key: seat.key,
    trader: new Withdrawer(seat.chain, {
      name: seat.key,
      random: new SeededRandom(at + 1),
      count: seat.count,
      report,
    }),
  }));
  const vaultDepositors = ((await wiring.vaultDepositors?.()) ?? []).map((seat, at) => ({
    key: seat.key,
    trader: new VaultDepositor(seat.chain, {
      name: seat.key,
      owner: seat.owner,
      random: new SeededRandom(at + 1),
      count: seat.count,
      report,
    }),
  }));
  const loopsOf = (
    intervalMs: number,
    bots: { key: string; trader: { tick(): Promise<void> } }[],
  ) =>
    bots.map(({ key, trader }) =>
      every(
        intervalMs,
        () => trader.tick(),
        (error) => problems.onError(`${key} round`, error),
        () => problems.onRecovered(`${key} round`),
      ),
    );

  let last: RoundReport | null = null;
  let failure: unknown = null;
  const round = async (): Promise<void> => {
    try {
      last = await maker.round();
      failure = null;
    } catch (error) {
      failure = error;
      throw error;
    }
  };

  const trading = () => {
    if (failure !== null) return { ready: false, reason: "the house maker's last round failed" };
    if (last === null) return { ready: false, reason: "the house maker has not finished a round" };
    if (last.halted !== null) return { ready: false, reason: `the house maker: ${last.halted}` };
    return { ready: true };
  };

  return {
    start: () => {
      last = null;
      failure = null;
      return [
        every(
          config.HOUSE_MAKER_TICK_MS,
          round,
          (error) => problems.onError("house maker round", error),
          () => problems.onRecovered("house maker round"),
        ),
        ...loopsOf(config.EXIT_TRADER_INTERVAL_MS, exitTraders),
        ...loopsOf(config.ISOLATED_TRADER_INTERVAL_MS, isolatedTraders),
        ...loopsOf(config.WITHDRAWER_INTERVAL_MS, withdrawers),
        ...loopsOf(config.VAULT_DEPOSITOR_INTERVAL_MS, vaultDepositors),
      ];
    },
    trading,
    tradingWhileAsleep: () => ({ ready: true }),
    withdrawQuotes: async () => {
      const failed = await maker.withdraw();
      if (failed.length > 0) {
        problems.onError(
          `the house maker could not cancel its quotes in markets ${failed.join(", ")}; they stand until it runs again`,
          null,
        );
      }
    },
    confirmHedgesBeforeSleep: async () => {},
  };
};
