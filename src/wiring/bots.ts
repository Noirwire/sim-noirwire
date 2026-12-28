import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { houseSeatTraderKey, makerTraderKey } from "../bots/bot-traders.js";
import { FundingUpdater } from "../bots/funding-updater.js";
import { HedgeController, type HedgeGate } from "../hedge/hedge-controller.js";
import type { HedgeVenue } from "../hedge/hedge-venue.js";
import { UnknownOrderStore, hedgeOrderPath } from "../hedge/unknown-order-store.js";
import { healthPing } from "../bots/health-ping.js";
import { HouseMaker, type HouseMakerOptions } from "../bots/house-maker.js";
import { Liquidator } from "../bots/liquidator.js";
import { MakerControl, controlPath } from "../bots/maker-control.js";
import { MakerRisk, type MakerVoice } from "../bots/maker-risk.js";
import { MakerSafety } from "../bots/maker-safety.js";
import { MakerLedger, makerStatePath } from "../bots/maker-state.js";
import { NoiseTaker } from "../bots/noise-taker.js";
import { SeededRandom } from "../bots/rng.js";
import { SharedHouse } from "../bots/shared-quoting.js";
import { type Config, isMainnet } from "../config/config.js";
import { assertProgramMakerConfig, programMakerConfigOf } from "../config/program-maker.js";
import { systemClock } from "../engine/clock.js";
import type { MarketConfig } from "../engine/markets.js";
import type { TraderKey, Venue } from "../engine/types.js";
import { DEFAULT_GLOBAL_SETTINGS } from "../markets/quote-plan.js";
import {
  MagicblockPrice,
  MagicblockReference,
  SOL_USD_FEED_NUMBER,
  magicblockPriceAddress,
  rollupPriceLink,
} from "../prices/magicblock-price.js";
import {
  ReferencePrice,
  type ReferenceReader,
  referenceSources,
} from "../prices/reference-price.js";
import type { CurveBook, CurveState } from "../markets/curve-book.js";
import { marketByPerpetualId } from "../markets/catalogue.js";
import { closedWhen } from "../markets/sessions.js";
import { type Repeating, every } from "../scheduling/repeating.js";
import { KeeperHeartbeat, type KeeperProblemSource } from "./keeper-heartbeat.js";
import { NetworkKeeperHeartbeat, keeperSources } from "./keeper-network-heartbeat.js";
import { REFERENCE_BASE_TOKEN, wireMarketReferences } from "./market-references.js";
import { openProgramBots } from "./program-bots.js";
import { TradingWatch } from "./trading-watch.js";
import type { BotSizes, VenueWiring } from "./venue-wiring.js";

const MAKER_QUOTE_PER_POSITION_LIMIT = 4n;
const SPOT_MAKER_BASE_PER_TAKER_BASE = 10n;
/** The funding updater decides by its own clock whether an update is due; this is how often it looks. */
const FUNDING_CHECK_AT_MOST_EVERY_MS = 5_000;
/** A read of the venue's markets, or of the keeper's heartbeat file, that takes longer than this counts as failed. */
const MARKETS_READ_DEADLINE_MS = 10_000;
const MARKET_NOT_READ_YET = "the market has not been read yet";
/** A maker with no quotes resting for longer than this while the service is awake makes trading not ready. */
const MAKER_SILENT_NOT_READY_MS = 60_000;
/** A maker quoting normally with one side empty for longer than this while the service is awake makes trading not ready. */
const MAKER_SIDE_EMPTY_NOT_READY_MS = 15_000;

/** `read`'s answer, or an error once the deadline passes. An answer that comes later is dropped. */
const readWithinDeadline = <T>(
  read: () => Promise<T>,
  what = "the venue did not list its markets",
): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${what} within ${MARKETS_READ_DEADLINE_MS} ms`));
    }, MARKETS_READ_DEADLINE_MS);
    read().then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

/**
 * The keeper's heartbeat from the transport the settings name: the network (signed statuses from one
 * or more keepers) or, as ever, the file. With neither, mainnet fails closed and the other networks
 * leave the keeper out of it.
 */
const keeperHeartbeatFor = (config: Config): KeeperProblemSource => {
  if (config.KEEPER_HEARTBEAT_URLS && config.KEEPER_HEARTBEAT_SECRETS_FILE) {
    return new NetworkKeeperHeartbeat({
      sources: keeperSources(
        config.KEEPER_HEARTBEAT_URLS,
        readKeeperSecrets(config.KEEPER_HEARTBEAT_SECRETS_FILE),
      ),
      network: config.NETWORK,
      minHealthy: config.KEEPER_HEARTBEAT_MIN_HEALTHY,
      maxAgeMs: config.KEEPER_HEARTBEAT_MAX_AGE_MS,
      pollEveryMs: config.KEEPER_HEARTBEAT_POLL_MS,
      clock: systemClock,
    });
  }
  const keeperFile = config.KEEPER_HEARTBEAT_FILE;
  return new KeeperHeartbeat(
    keeperFile
      ? () =>
          readWithinDeadline(
            () => readFile(keeperFile, "utf8"),
            "the keeper heartbeat file was not read",
          )
      : undefined,
    isMainnet(config),
    config.KEEPER_HEARTBEAT_MAX_AGE_MS,
    systemClock,
  );
};

const readKeeperSecrets = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new Error("KEEPER_HEARTBEAT_SECRETS_FILE must be a readable file");
  }
};

export interface BotProblems {
  onError(what: string, error: unknown): void;
  onRecovered(what: string): void;
}

/** What the maker says to an operator goes to the log, as an event with no error behind it. */
const makerVoice = (problems: BotProblems): MakerVoice => ({
  alert: (message) => problems.onError(message, null),
  notice: (message) => problems.onError(message, null),
});

/** HEDGE_ENABLED is set but the service cannot hedge as configured. It cannot start. */
export class HedgeNotAvailable extends Error {
  constructor(reason: string) {
    super(`HEDGE_ENABLED=1 cannot start: ${reason}`);
    this.name = "HedgeNotAvailable";
  }
}

/** The hedge controller for one maker, or nothing while hedging is off. */
const hedgeController = (
  config: Config,
  market: MarketConfig,
  ledger: MakerLedger,
  reference: ReferenceReader,
  botVenue: Venue,
  hedgeVenue: HedgeVenue | undefined,
  problems: BotProblems,
  trader: TraderKey,
): HedgeController => {
  if (!hedgeVenue) {
    throw new HedgeNotAvailable(
      "no hedge venue was supplied. Set HEDGE_VENUE_MODULE, or unset HEDGE_ENABLED to run the maker unhedged.",
    );
  }
  if (config.HEDGE_SOFT_UNHEDGED_NUSD >= config.HEDGE_HARD_UNHEDGED_NUSD) {
    throw new HedgeNotAvailable("HEDGE_SOFT_UNHEDGED_NUSD must be below HEDGE_HARD_UNHEDGED_NUSD.");
  }
  return new HedgeController({
    venue: hedgeVenue,
    clock: systemClock,
    reference,
    makerPosition: async () =>
      (await botVenue.traderState(trader)).positions[market.id]?.size ?? 0n,
    makerMode: () => ledger.hedgeMode,
    voice: makerVoice(problems),
    market: market.id,
    unknownOrders: new UnknownOrderStore(hedgeOrderPath(config.DATA_DIR, market.id)),
    settings: {
      softUnhedgedNotional: config.HEDGE_SOFT_UNHEDGED_NUSD,
      hardUnhedgedNotional: config.HEDGE_HARD_UNHEDGED_NUSD,
      confirmTimeoutMs: config.HEDGE_CONFIRM_TIMEOUT_SECONDS * 1_000,
      maxLeverage: config.HEDGE_MAX_LEVERAGE,
    },
  });
};

/**
 * The risk rules for one perpetual maker, over that market's own reference price. The hedge is
 * SOL's alone (the hedge venue trades SOL), so any other market runs the loss limits, the kill
 * switch, the price-move and mark-lag pulls and the keeper rule with no hedge behind them. A
 * market that is not open all day pulls its quotes while its session is shut or reopening.
 */
const makerSafety = (
  market: MarketConfig,
  ledger: MakerLedger,
  reference: ReferenceReader,
  control: MakerControl,
  problems: BotProblems,
  keeper: KeeperProblemSource,
  hedge?: HedgeGate,
): MakerSafety => {
  if (market.kind !== "perp") {
    throw new Error(
      `HOUSE_MAKER_RISK_RULES cannot cover ${market.id}: the risk rules are written for ` +
        "perpetuals only. Leave the market out of the deployment.",
    );
  }
  const voice = makerVoice(problems);
  const listed = marketByPerpetualId(market.id);
  return new MakerSafety({
    reference,
    risk: new MakerRisk(ledger, systemClock, market.id, voice),
    control,
    clock: systemClock,
    voice,
    market: market.id,
    hedge,
    keeper,
    marketClosed: listed && closedWhen(listed),
  });
};

const houseMaker = (
  config: Config,
  market: MarketConfig,
  sizes: BotSizes,
  extras: Pick<
    HouseMakerOptions,
    "safety" | "marketClosed" | "ledger" | "afterRequote" | "onCurveState" | "shared"
  >,
): HouseMaker =>
  new HouseMaker({
    market: market.id,
    kind: market.kind,
    baseToken: market.base,
    quoteToken: market.quote,
    levels: config.HOUSE_MAKER_LEVELS,
    spreadBps: config.HOUSE_MAKER_SPREAD_BPS,
    levelStepBps: config.HOUSE_MAKER_LEVEL_STEP_BPS,
    baseSizePerLevel: sizes.makerLevel,
    requoteThresholdBps: config.HOUSE_MAKER_REQUOTE_THRESHOLD_BPS,
    requoteIntervalMs: config.HOUSE_MAKER_REQUOTE_INTERVAL_MS,
    positionLimitNotional: config.HOUSE_MAKER_POSITION_LIMIT_NUSD,
    maxSkewBps: config.HOUSE_MAKER_MAX_SKEW_BPS,
    lotSize: sizes.lotSize,
    startingQuoteBalance: config.HOUSE_MAKER_POSITION_LIMIT_NUSD * MAKER_QUOTE_PER_POSITION_LIMIT,
    startingBaseBalance: config.NOISE_TAKER_STARTING_BASE * SPOT_MAKER_BASE_PER_TAKER_BASE,
    clock: systemClock,
    ...extras,
  });

const noiseTaker = (
  config: Config,
  market: MarketConfig,
  sizes: BotSizes,
  random: SeededRandom,
): NoiseTaker =>
  new NoiseTaker({
    market: market.id,
    baseToken: market.base,
    traderCount: Math.min(config.NOISE_TAKER_ACTIVE, config.NOISE_TAKER_COUNT),
    minSize: sizes.takerMin,
    maxSize: sizes.takerMax,
    lotSize: sizes.lotSize,
    minIntervalMs: config.NOISE_TAKER_MIN_INTERVAL_MS,
    maxIntervalMs: config.NOISE_TAKER_MAX_INTERVAL_MS,
    worstPriceSlippageBps: config.NOISE_TAKER_WORST_SLIPPAGE_BPS,
    startingQuoteBalance: config.NOISE_TAKER_STARTING_NUSD,
    startingBaseBalance: sizes.takerStartingBase,
    clock: systemClock,
    random,
  });

/**
 * Whether the makers are quoting under a working hedge. Not the same as the process being alive. A
 * hedge that is only `lagging` counts as ready (the maker already quotes wider for it). A venue that
 * would refuse the maker's quotes counts as not ready too, which covers a stale mark (a price crank
 * that is down) and a dislocated or paused market. The liquidation keeper runs outside this
 * process, so it is covered through its heartbeat file (`KEEPER_HEARTBEAT_FILE`): a stale, missing
 * or malformed heartbeat is not ready, and so is no file configured on mainnet. The same heartbeat
 * also acts: while it is not fresh, every maker pulls its quotes and places none until the
 * heartbeat is fresh again; only a flatten trades the position down.
 */
export interface TradingReadiness {
  ready: boolean;
  /** What is wrong, in words, when it is not ready. */
  reason?: string;
}

export interface OpenedBots {
  /** Starts every bot's loop. */
  start(): Repeating[];
  /** Not ready while a maker is stopped, its hedge is blind or the venue would refuse its quotes. */
  trading(): TradingReadiness;
  /** Asleep nothing quotes, so the only thing wrong can be a hedge position left open with no maker to manage it. */
  tradingWhileAsleep(): TradingReadiness;
  /** Takes every maker's quotes off the venue. Call it once the loops have stopped. */
  withdrawQuotes(): Promise<void>;
  /**
   * Reads every hedge account once, with the venue call deadlines, for the asleep readiness answer. Call it
   * once the loops have stopped. A read that fails leaves that hedge unconfirmed, which is not ready.
   */
  confirmHedgesBeforeSleep(): Promise<void>;
}

/** The bots that run only beside the house maker on the program layout, by the setting that counts them. */
const PROGRAM_LAYOUT_BOTS = [
  "EXIT_TRADERS",
  "ISOLATED_TRADERS",
  "WITHDRAWERS",
  "VAULT_DEPOSITORS",
] as const;

/** The SOL/USD price inside the rollup, which the maker follows over the rollup's own endpoints. */
const magicblockPrice = (config: Config): MagicblockPrice => {
  const { ROLLUP_RPC_URL: rpcUrl, ROLLUP_WS_URL: wsUrl } = config;
  if (!rpcUrl || !wsUrl) {
    throw new Error("MAGICBLOCK_REFERENCE=on needs ROLLUP_RPC_URL and ROLLUP_WS_URL.");
  }
  const address = magicblockPriceAddress(SOL_USD_FEED_NUMBER);
  return new MagicblockPrice(address, () => rollupPriceLink(rpcUrl, wsUrl, address), systemClock);
};

/**
 * Opens and funds the makers, and returns what starts every bot's loop: a
 * maker per market, a noise taker per market and one liquidator where they
 * are enabled, and the funding updater where the venue needs one. Starting is
 * separate from opening so that the loops can be stopped and started again
 * without opening anything twice. Opening is safe to repeat after a failure.
 */
export const openBots = async (
  config: Config,
  wiring: VenueWiring,
  problems: BotProblems,
  hedgeVenue?: HedgeVenue,
  curves?: CurveBook,
): Promise<OpenedBots> => {
  const { venue, botVenue, botMarkets } = wiring;
  const random = new SeededRandom(config.NOISE_TAKER_SEED);
  const makers: HouseMaker[] = [];
  const takers: NoiseTaker[] = [];
  const hedges: { market: string; controller: HedgeController }[] = [];
  const ledgers: { market: string; ledger: MakerLedger }[] = [];
  for (const name of PROGRAM_LAYOUT_BOTS) {
    if (config[name] > 0 && !config.HOUSE_MAKER_PROGRAM_LAYOUT) {
      throw new Error(
        `${name} runs only beside the house maker on the program layout: set HOUSE_MAKER_PROGRAM_LAYOUT=1, or ${name}=0.`,
      );
    }
  }
  if (config.HOUSE_MAKER_PROGRAM_LAYOUT) {
    const programConfig = programMakerConfigOf(config);
    assertProgramMakerConfig(programConfig);
    return openProgramBots(config, wiring, problems, programConfig);
  }
  const rules = config.HOUSE_MAKER_RISK_RULES;
  if (config.HEDGE_ENABLED && !rules) {
    throw new HedgeNotAvailable(
      "the hedge couples to the maker's risk rules, so set HOUSE_MAKER_RISK_RULES=1.",
    );
  }
  if (config.MAGICBLOCK_REFERENCE && !rules) {
    throw new Error(
      "MAGICBLOCK_REFERENCE=on feeds the maker's risk rules, so set HOUSE_MAKER_RISK_RULES=1.",
    );
  }
  if (config.HOUSE_MAKER_SHARED_BUDGET && config.VENUE !== "memory") {
    throw new Error(
      "HOUSE_MAKER_SHARED_BUDGET=1 runs only on the in-memory venue: the rollup venue has no shared seat for the makers.",
    );
  }
  const house = config.HOUSE_MAKER_SHARED_BUDGET
    ? new SharedHouse({
        trader: houseSeatTraderKey,
        quoteToken: "nUSD",
        seatFloat: config.HOUSE_MAKER_POSITION_LIMIT_NUSD * MAKER_QUOTE_PER_POSITION_LIMIT,
        settings: {
          ...DEFAULT_GLOBAL_SETTINGS,
          levelStepBps: config.HOUSE_MAKER_LEVEL_STEP_BPS,
          maxSkewBps: config.HOUSE_MAKER_MAX_SKEW_BPS,
        },
        onError: (market, error) => problems.onError(`${market} maker tick`, error),
        onRecovered: (market) => problems.onRecovered(`${market} maker tick`),
      })
    : null;
  const magicblock = config.MAGICBLOCK_REFERENCE ? magicblockPrice(config) : null;
  const solReference: ReferenceReader | null = !rules
    ? null
    : magicblock
      ? new MagicblockReference(magicblock, systemClock, {
          maxAgeMs: config.MAGICBLOCK_MAX_AGE_MS,
        })
      : new ReferencePrice(referenceSources(), systemClock);
  const { ROLLUP_RPC_URL: rollupRpcUrl, ROLLUP_WS_URL: rollupWsUrl } = config;
  const wired =
    solReference &&
    wireMarketReferences(botMarkets, solReference, {
      link:
        rollupRpcUrl && rollupWsUrl
          ? (address) => rollupPriceLink(rollupRpcUrl, rollupWsUrl, address)
          : undefined,
      maxAgeMs: config.MAGICBLOCK_MAX_AGE_MS,
      clock: systemClock,
    });
  const reference = wired?.references ?? null;
  const control = new MakerControl(controlPath(config.DATA_DIR));
  const afterRequote = config.HEALTHCHECK_URL
    ? healthPing(config.HEALTHCHECK_URL, problems)
    : undefined;
  // Readiness is a synchronous function of cached state, so the heartbeat is read by the readiness loop, not by `trading()`.
  // Every maker's safety reads the same heartbeat.
  const keeper = keeperHeartbeatFor(config);
  for (const market of botMarkets) {
    const sizes = await wiring.botSizes(market);
    // What a maker must remember lives beside the snapshot; the in-memory venue forgets it all at a restart.
    const ledger =
      rules || config.VENUE === "rollup"
        ? await MakerLedger.open(makerStatePath(config.DATA_DIR, market.id), {
            requireSavedState: isMainnet(config),
          })
        : undefined;
    if (ledger?.startedWithoutState) {
      problems.onError(
        `ALERT ${market.id} maker: no saved state was found on mainnet, so it starts stopped and reduce-only for the hedge. ` +
          `If this is the right data directory, run "node dist/kill-switch.js resume" to start it.`,
        null,
      );
    }
    const shared = house !== null && market.kind === "perp" ? house : undefined;
    const hedge =
      config.HEDGE_ENABLED && reference && ledger && market.base === REFERENCE_BASE_TOKEN
        ? hedgeController(
            config,
            market,
            ledger,
            reference,
            botVenue,
            hedgeVenue,
            problems,
            shared?.trader ?? makerTraderKey(market.id),
          )
        : undefined;
    if (ledger) ledgers.push({ market: market.id, ledger });
    if (hedge) hedges.push({ market: market.id, controller: hedge });
    const safety =
      reference && ledger
        ? makerSafety(market, ledger, reference, control, problems, keeper, hedge)
        : undefined;
    const onCurveState =
      curves && market.kind === "perp"
        ? (state: CurveState): void => curves.report(market.id, state)
        : undefined;
    const listed = marketByPerpetualId(market.id);
    const maker = houseMaker(config, market, sizes, {
      safety,
      marketClosed: safety || !listed ? undefined : closedWhen(listed),
      ledger,
      afterRequote,
      onCurveState,
      shared,
    });
    await maker.ensureOpen(botVenue);
    makers.push(maker);
    if (shared) shared.add(maker);
    if (config.NOISE_TAKERS_ENABLED) takers.push(noiseTaker(config, market, sizes, random));
  }
  await wiring.afterMakersOpen();

  const perpMarkets = botMarkets.filter((market) => market.kind === "perp").map(({ id }) => id);
  const liquidator = config.LIQUIDATOR_ENABLED
    ? new Liquidator({
        markets: perpMarkets,
        startingQuoteBalance: config.LIQUIDATOR_STARTING_NUSD,
      })
    : null;
  const fundingUpdater = new FundingUpdater({
    markets: perpMarkets,
    intervalMs: config.FUNDING_INTERVAL_MS,
    clock: systemClock,
  });
  const loop = (what: string, intervalMs: number, tick: () => Promise<void>): Repeating =>
    every(
      intervalMs,
      tick,
      (error) => problems.onError(what, error),
      () => problems.onRecovered(what),
    );
  /**
   * Why the venue would refuse each maker's quotes, as the last read found. Every market starts as
   * not read yet and goes back to it on a wake, so trading is not ready before a read has said it is.
   */
  const quotesRefused = new Map<string, string>();
  const markNotRead = (): void => {
    for (const { id } of botMarkets) quotesRefused.set(id, MARKET_NOT_READ_YET);
  };
  markNotRead();
  const readQuotesRefused = async (): Promise<void> => {
    let infos: Awaited<ReturnType<typeof botVenue.markets>>;
    try {
      infos = await readWithinDeadline(() => botVenue.markets());
    } catch (error) {
      for (const { id } of botMarkets) quotesRefused.set(id, "the market could not be read");
      throw error;
    }
    for (const { id } of botMarkets) {
      const info = infos.find((entry) => entry.id === id);
      const refused = info ? info.quotesRefusedBecause : "the venue does not list the market";
      if (refused !== undefined && info?.takesReduceOnlyOrders !== true)
        quotesRefused.set(id, refused);
      else quotesRefused.delete(id);
    }
  };
  /** When the loops last started: silence before a wake is not counted against the maker. */
  let awakeSinceMs = systemClock.nowMs();
  // With no maker there is nothing to quote and trading has nothing to be not ready about, so there is nothing to watch.
  const watch =
    botMarkets.length > 0
      ? new TradingWatch(() => trading(), makerVoice(problems), systemClock)
      : null;
  const start = (): Repeating[] => {
    awakeSinceMs = systemClock.nowMs();
    const loops = [
      ...makers.flatMap((maker, at) =>
        house !== null && botMarkets[at].kind === "perp"
          ? []
          : [
              loop(`${botMarkets[at].id} maker tick`, config.HOUSE_MAKER_TICK_MS, () =>
                maker.tick(botVenue),
              ),
            ],
      ),
      ...(house === null
        ? []
        : [
            loop("shared house maker cycle", config.HOUSE_MAKER_TICK_MS, () =>
              house.cycle(botVenue),
            ),
          ]),
      ...hedges.map(({ market, controller }) =>
        loop(`${market} hedge tick`, config.HOUSE_MAKER_TICK_MS, () => controller.tick()),
      ),
      ...takers.map((taker, at) =>
        loop(`${botMarkets[at].id} taker tick`, config.NOISE_TAKER_TICK_MS, () =>
          taker.tick(botVenue),
        ),
      ),
    ];
    if (magicblock) loops.push(magicblock.follow());
    for (const feed of wired?.feeds ?? []) loops.push(feed.follow());
    if (watch) {
      watch.resume();
      markNotRead();
      keeper.reset();
      loops.push(
        loop("trading readiness", config.HOUSE_MAKER_TICK_MS, async () => {
          const keeperRead = keeper.poll();
          try {
            await readQuotesRefused();
          } finally {
            await keeperRead;
            watch.check();
          }
        }),
      );
    }
    if (liquidator) {
      loops.push(
        loop("liquidator tick", config.LIQUIDATOR_INTERVAL_MS, () =>
          liquidator.tick(botVenue, wiring.liquidationTargets()),
        ),
      );
    }
    if (wiring.needsFundingUpdater) {
      loops.push(
        loop(
          "funding update",
          Math.min(config.FUNDING_INTERVAL_MS, FUNDING_CHECK_AT_MOST_EVERY_MS),
          () => fundingUpdater.tick(venue),
        ),
      );
    }
    return loops;
  };
  const withdrawQuotes = async (): Promise<void> => {
    const withdrawn = await Promise.allSettled(makers.map((maker) => maker.withdraw(botVenue)));
    withdrawn.forEach((result, at) => {
      if (result.status === "rejected") {
        problems.onError(
          `${botMarkets[at].id} maker could not cancel its quotes; they expire by themselves`,
          result.reason,
        );
      }
    });
  };
  const confirmHedgesBeforeSleep = async (): Promise<void> => {
    await Promise.all(hedges.map(({ controller }) => controller.confirmBeforeSleep()));
  };
  const unmanagedHedges = (): string[] => [
    ...hedges
      .filter(({ controller }) => controller.hasUnmanagedPosition)
      .map(({ market }) => `${market} maker is stopped with an open hedge position`),
    ...hedges
      .filter(({ controller }) => controller.unconfirmedWhileAsleep)
      .map(({ market }) => `${market} hedge position could not be confirmed before sleep`),
  ];
  const unconfirmedCancels = (): string[] =>
    makers.flatMap((maker, at) =>
      maker.cancelUnconfirmed
        ? [`${botMarkets[at].id} maker's cancel is not confirmed, so its quotes may still stand`]
        : [],
    );
  // A maker that is stopped or held by an unknown order is reported as that, not a second time as silent.
  const silentMakers = (): string[] => {
    const nowMs = systemClock.nowMs();
    return makers.flatMap((maker, at) => {
      const silence = maker.notQuoting;
      const reported =
        ledgers.some(
          ({ market, ledger }) => market === botMarkets[at].id && ledger.state.mode === "stopped",
        ) || maker.quarantinedSinceMs !== null;
      if (reported) return [];
      const empty = maker.emptySide;
      if (!silence && empty) {
        const emptyMs = nowMs - Math.max(empty.sinceMs, awakeSinceMs);
        if (emptyMs <= MAKER_SIDE_EMPTY_NOT_READY_MS) return [];
        return [
          `${botMarkets[at].id} maker has no ${empty.side} resting (for ${Math.floor(emptyMs / 1_000)} s)`,
        ];
      }
      if (!silence) return [];
      const silentMs = nowMs - Math.max(silence.sinceMs, awakeSinceMs);
      if (silentMs <= MAKER_SILENT_NOT_READY_MS) return [];
      return [
        `${botMarkets[at].id} maker has had no quotes resting for ${Math.floor(silentMs / 1_000)} s: ${silence.because}`,
      ];
    });
  };
  const readinessOf = (problems: string[]): TradingReadiness =>
    problems.length === 0 ? { ready: true } : { ready: false, reason: problems.join("; ") };
  // With no maker nothing polls the heartbeat and there is nothing to quote, so it is not asked.
  const keeperProblems = (): string[] => {
    const problem = botMarkets.length > 0 ? keeper.problem() : undefined;
    return problem === undefined ? [] : [problem];
  };
  const trading = (): TradingReadiness =>
    readinessOf([
      ...ledgers
        .filter(({ ledger }) => ledger.state.mode === "stopped")
        .map(({ market }) => `${market} maker is stopped`),
      ...makers.flatMap((maker, at) =>
        maker.quarantinedSinceMs === null
          ? []
          : [`${botMarkets[at].id} maker is held by an order of unknown outcome`],
      ),
      ...unconfirmedCancels(),
      ...silentMakers(),
      ...hedges
        .filter(({ controller }) => controller.status() === "blind")
        .map(({ market }) => `${market} hedge is blind`),
      ...unmanagedHedges(),
      ...[...quotesRefused].map(([market, why]) => `${market} quotes would be refused: ${why}`),
      ...keeperProblems(),
    ]);
  const tradingWhileAsleep = (): TradingReadiness =>
    readinessOf([...unmanagedHedges(), ...unconfirmedCancels()]);
  return { start, trading, tradingWhileAsleep, withdrawQuotes, confirmHedgesBeforeSleep };
};
