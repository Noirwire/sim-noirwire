import { join } from "node:path";
import { PublicKey } from "@solana/web3.js";
import {
  exitTraderKey,
  houseSeatTraderKey,
  isolatedTraderKey,
  liquidatorTraderKey,
  makerTraderKey,
  takerTraderKey,
  vaultDepositorKey,
  withdrawerKey,
} from "../bots/bot-traders.js";
import type { ExitCounter } from "../bots/exit-trader.js";
import type { IsolatedCounter } from "../bots/isolated-trader.js";
import type { VaultCounter } from "../bots/vault-depositor.js";
import type { WithdrawerCounter } from "../bots/withdrawer.js";
import { programMakerConfigOf } from "../config/program-maker.js";
import { layoutProblems } from "../markets/program-layout-check.js";
import {
  ExitTraderCalls,
  NextLayoutChain,
  NextLayoutExits,
  NextLayoutIsolated,
  NextLayoutVault,
  NextLayoutWithdrawals,
  OwnSeatCalls,
  SharedMakerCalls,
} from "../rollup/program-next-layout.js";
import { type Config, isMainnet, questSettings, requiresKeyCheckpoint } from "../config/config.js";
import { runsMaker, servesAccountDesk, servesMarketData } from "../config/role.js";
import type { SnapshotData } from "../data/snapshot.js";
import { systemClock } from "../engine/clock.js";
import type { MarketConfig } from "../engine/markets.js";
import { enabledMarkets } from "../markets/enabled-markets.js";
import { SCALE, divScale, roundUpToStep } from "../engine/money.js";
import type { Venue } from "../engine/types.js";
import { placingOrdersThrough } from "../engine/venue-orders.js";
import { STILL_STARTING, VenueNotReady } from "../engine/venue-not-ready.js";
import { Admission } from "../gate/admission.js";
import { InviteList, OpenInvitations } from "../gate/invite-list.js";
import { SeatLedger } from "../gate/seat-ledger.js";
import type { DepositWatch } from "../quests/deposit-checker.js";
import { QuestService } from "../quests/quest-service.js";
import { hideAddresses } from "../logging/first-line.js";
import { type PublicDeployment, browserUrlsFor } from "../rollup/public-deployment.js";
import type { BotSpec } from "../rollup/bot-accounts.js";
import { executed } from "../rollup/chain-types.js";
import { connectionTo, requireNetwork } from "../rollup/connections.js";
import { solanaDepositChain } from "../rollup/deposit-chain.js";
import {
  type ChainTransaction,
  gaslessDepositBy,
  keyDepositAfter,
  sponsoredFundBy,
} from "../rollup/deposit-reading.js";
import type { FundRequests } from "../rollup/fund-desk.js";
import { requireMainnetDeployment } from "../rollup/mainnet-deployment.js";
import type { OpenDesk, OpenRequest } from "../rollup/open-desk.js";
import { Program, readKeyCheckpoints } from "../rollup/program.js";
import { type Readiness, RollupVenue } from "../rollup/rollup-venue.js";
import {
  type RollupSettings,
  deployedMarkets,
  loadDeployment,
  loadRollupSettings,
} from "../rollup/settings.js";
import { COLLATERAL_TOKEN, deployedToken } from "../rollup/tokens.js";
import { countsFill } from "../data/stats.js";
import { depositSponsorKey } from "./deposit-sponsor.js";
import { UserOrderCount } from "./user-order-count.js";
import { type PublicData, type VenueWiring, recordAndBroadcastFill } from "./venue-wiring.js";

export interface RollupWiringOptions {
  config: Config;
  data: PublicData;
  snapshot: SnapshotData | null;
  onError(what: string, error: unknown): void;
  onRecovered(what: string): void;
  onUnreachable(): void;
}

type BotRole = Omit<BotSpec, "owner">;

/** What each exit trader's seat is topped up to: room for a position at ten times its market's smallest order. */
const EXIT_TRADER_NUSD = 2_000n * SCALE;
/** What each isolated trader's seat is topped up to: room for a bucket at four times a small position's margin. */
const ISOLATED_TRADER_NUSD = 2_000n * SCALE;
/** What each withdrawer's seat is topped up to, at the start and whenever it and its wallet run low. */
const WITHDRAWER_NUSD = 500n * SCALE;
/** What each vault depositor's seat is topped up to: it asks the vault for a tenth of it or so at a time. */
const VAULT_DEPOSITOR_NUSD = 2_000n * SCALE;

const NOT_CONNECTED: Readiness = {
  connected: false,
  pricesFresh: false,
  botsFunded: false,
};

const NO_FAUCET = {
  ok: false,
  status: 503,
  reason: "this deployment has no faucet: test funds are not handed out here",
} as const;

/** A request that needs the venue before the service has connected to it is refused, not failed. */
const refusedWhileStarting = (error: unknown) => {
  if (!(error instanceof VenueNotReady)) throw error;
  return { ok: false, status: 503, reason: error.reason } as const;
};

const SEAT_RECORD_FILE = "gate-seats.json";

const inviteList = (config: Config, onError: RollupWiringOptions["onError"]): InviteList => {
  if (!config.GATE_INVITES_FILE) throw new Error("GATE_INVITES_FILE is not set");
  return new InviteList(config.GATE_INVITES_FILE, (line) => onError(`gate: ${line}`, null));
};

/** The mainnet gate's rules: its invite list, the record of the seats it signed for, and the day's limits. */
const gateAdmission = (
  config: Config,
  seatLedger: SeatLedger,
  onError: RollupWiringOptions["onError"],
): Admission => {
  return new Admission(
    config.GATE_OPEN ? new OpenInvitations() : inviteList(config, onError),
    seatLedger,
    { perDay: config.GATE_SEATS_PER_DAY, perAskerPerDay: config.GATE_SEATS_PER_IP_PER_DAY },
    systemClock,
  );
};

const QUESTS_FOLDER = "quests";

/** What the first deposit quest reads of Solana, or null when the deployment has no collateral token. */
const depositWatchFor = (
  rollup: RollupSettings,
  gaslessSponsor: string,
  ownSponsor: string | undefined,
  onError: RollupWiringOptions["onError"],
): DepositWatch | null => {
  const token = deployedToken(rollup.deployment, COLLATERAL_TOKEN);
  if (!token) {
    onError("quests: the deployment names no collateral token, so no deposit is recognised", null);
    return null;
  }
  const gasless = (wallet: string, transaction: ChainTransaction) =>
    gaslessDepositBy(gaslessSponsor, token.mint, wallet, transaction);
  return {
    chain: solanaDepositChain(connectionTo(rollup.solanaRpcUrl)),
    qualifies: gasless,
    ...(ownSponsor
      ? {
          lead: (wallet: string, transaction: ChainTransaction) =>
            sponsoredFundBy(ownSponsor, token.mint, wallet, transaction),
          keyQualifies: (key: string, transaction: ChainTransaction, afterSlot: number) =>
            keyDepositAfter(gaslessSponsor, token.mint, key, transaction, afterSlot),
        }
      : {}),
  };
};

/** The quest service, or null unless the quest settings are all set. Throws when a quest file cannot be read. */
const questServiceFor = (
  config: Config,
  markets: readonly MarketConfig[],
  seatLedger: SeatLedger | null,
  rollup: RollupSettings,
  onError: RollupWiringOptions["onError"],
): QuestService | null => {
  const settings = questSettings(config);
  if (!settings) return null;
  if (!seatLedger) {
    onError(
      "quests: this service keeps no seat record, so the Get started quest is never completed here",
      null,
    );
  }
  return new QuestService({
    folder: join(config.DATA_DIR, QUESTS_FOLDER),
    clock: systemClock,
    markets: markets.map((market) => market.id),
    questIds: settings.questIds,
    deposits: settings.depositSponsor
      ? depositWatchFor(
          rollup,
          settings.depositSponsor,
          depositSponsorKey(config)?.publicKey.toBase58(),
          onError,
        )
      : null,
    seatOpened: seatLedger ? (wallet) => seatLedger.openedFor(wallet) !== undefined : null,
    push: { url: settings.url, apiKey: settings.apiKey, fetch },
    onError,
  });
};

/**
 * One maker per market, or the one house seat on the shared-budget layout, then the takers, the
 * liquidator, and the exit traders, isolated traders, withdrawers and vault depositors when they
 * run: each a trader with a seat of its own. A bot's seed is its place in this list, so the makers
 * keep theirs whichever of the others run.
 */
const botRoles = (
  markets: readonly MarketConfig[],
  takerKeys: string[],
  liquidator: boolean,
  houseSeatCalls: SharedMakerCalls | undefined,
  ownSeatBots: BotRole[],
): BotRole[] => [
  ...(houseSeatCalls
    ? [{ key: houseSeatTraderKey, tradesPerps: true, tradesSpot: false, calls: houseSeatCalls }]
    : markets.map((market) => ({
        key: makerTraderKey(market.id),
        tradesPerps: market.kind === "perp",
        tradesSpot: market.kind === "spot",
      }))),
  ...takerKeys.map((key) => ({ key, tradesPerps: true, tradesSpot: true })),
  ...(liquidator ? [{ key: liquidatorTraderKey, tradesPerps: true, tradesSpot: false }] : []),
  ...ownSeatBots,
];

/**
 * The rollup venue, as soon as the service can reach the rollup. Until `prepare`
 * has succeeded, nothing here is connected: the venue the routes see answers
 * with `VenueNotReady`, and the rest answers as a service that is not ready.
 * Configuration that is wrong still throws here, before anything starts.
 *
 * The marks are the program's own and so is funding: nothing here publishes
 * a price or advances funding. Only the markets the deployment has are followed.
 */
export const rollupWiring = (options: RollupWiringOptions): VenueWiring => {
  const { config, data, snapshot, onError, onRecovered } = options;
  const mainnet = isMainnet(config);
  const role = config.SIM_ROLE;
  const makerHere = runsMaker(role);
  const deskHere = servesAccountDesk(role);
  const deployment = loadDeployment(config);
  if (mainnet) requireMainnetDeployment(deployment);
  const markets = deployedMarkets(deployment, enabledMarkets(config));
  const ownSeatBotCount =
    config.EXIT_TRADERS + config.ISOLATED_TRADERS + config.WITHDRAWERS + config.VAULT_DEPOSITORS;
  if (
    makerHere &&
    !deployment.faucet &&
    (config.NOISE_TAKERS_ENABLED || config.LIQUIDATOR_ENABLED || ownSeatBotCount > 0)
  ) {
    throw new Error(
      "this deployment has no faucet, so only the house makers can run on it: " +
        "set NOISE_TAKERS_ENABLED=0, LIQUIDATOR_ENABLED=0, EXIT_TRADERS=0, ISOLATED_TRADERS=0, " +
        "WITHDRAWERS=0 and VAULT_DEPOSITORS=0",
    );
  }
  const takerKeys =
    makerHere && config.NOISE_TAKERS_ENABLED
      ? Array.from({ length: config.NOISE_TAKER_COUNT }, (_, i) => takerTraderKey(i))
      : [];
  // A process that is not the maker has no bots at all: no seeds, no seats, nothing to open or fund.
  const houseSeatCalls =
    makerHere && config.HOUSE_MAKER_PROGRAM_LAYOUT
      ? new SharedMakerCalls(new PublicKey(deployment.programId))
      : undefined;
  const exitCalls = houseSeatCalls && new ExitTraderCalls(new PublicKey(deployment.programId));
  const ownSeatCalls = houseSeatCalls && new OwnSeatCalls(new PublicKey(deployment.programId));
  const seatRoles = (
    calls: BotRole["calls"] | undefined,
    count: number,
    keyOf: (at: number) => string,
  ): BotRole[] =>
    calls
      ? Array.from({ length: count }, (_, at) => ({
          key: keyOf(at),
          tradesPerps: true,
          tradesSpot: false,
          calls,
        }))
      : [];
  const exitTraderRoles = seatRoles(exitCalls, config.EXIT_TRADERS, exitTraderKey);
  const isolatedTraderRoles = seatRoles(ownSeatCalls, config.ISOLATED_TRADERS, isolatedTraderKey);
  const withdrawerRoles = seatRoles(ownSeatCalls, config.WITHDRAWERS, withdrawerKey);
  const vaultDepositorRoles = seatRoles(ownSeatCalls, config.VAULT_DEPOSITORS, vaultDepositorKey);
  /** The house maker's markets, the bots of their own seats each on one, in turn. */
  const marketOfBot = (at: number): number => {
    const marketIds = programMakerConfigOf(config).markets.map(({ marketId }) => marketId);
    return marketIds[at % marketIds.length]!;
  };
  const roles = makerHere
    ? botRoles(markets, takerKeys, config.LIQUIDATOR_ENABLED, houseSeatCalls, [
        ...exitTraderRoles,
        ...isolatedTraderRoles,
        ...withdrawerRoles,
        ...vaultDepositorRoles,
      ])
    : [];
  const settings = loadRollupSettings(config, deployment, roles.length, role);
  // On mainnet the private endpoints may carry a key: no log line or answer repeats one.
  if (mainnet) {
    hideAddresses([
      settings.solanaRpcUrl,
      settings.rollupRpcUrl,
      settings.rollupWsUrl,
      settings.depositRpcUrl,
    ]);
  }
  for (const [at, market] of makerHere && !houseSeatCalls ? markets.entries() : []) {
    onError(
      `the ${market.id} maker's seat owner is ${settings.botOwners[at]?.publicKey.toBase58()}; ` +
        "on a market with a maker list, the exchange admin lists it with set_seat_access",
      null,
    );
  }

  // The counters cover what this process saw happen, not what the tape still holds from before.
  const countingSinceMs = Date.now();
  const userOrders = new UserOrderCount();
  const restoredStats = snapshot?.stats !== undefined;
  if (snapshot?.stats) data.stats.restore(snapshot.stats);
  if (snapshot?.userOrderBaseline !== undefined) {
    userOrders.startFrom(BigInt(snapshot.userOrderBaseline));
  }

  const seatLedger =
    mainnet && deskHere
      ? new SeatLedger(join(config.DATA_DIR, SEAT_RECORD_FILE), systemClock)
      : null;
  const quests = servesMarketData(role)
    ? questServiceFor(config, markets, seatLedger, settings, onError)
    : null;

  let rollup: RollupVenue | null = null;
  let networkChecked = false;

  const connected = (): RollupVenue => {
    if (!rollup) throw new VenueNotReady(STILL_STARTING);
    return rollup;
  };

  const connect = (): Promise<RollupVenue> =>
    RollupVenue.connect({
      program: new Program(settings.deployment.programId),
      settings,
      markets,
      bots: roles.map((role, at) => ({ ...role, owner: settings.botOwners[at] })),
      recordedThrough: snapshot?.tapeCursors ?? {},
      keyCheckpoints: readKeyCheckpoints(snapshot?.orderKeyCheckpoints),
      keyReset: requiresKeyCheckpoint(config) ? "refuse" : "replace",
      handlers: {
        onFill: ({ fill, origin, botSides, replayed }) => {
          quests?.acceptFill(fill, botSides);
          if (replayed) {
            data.tape.record(fill);
            return;
          }
          recordAndBroadcastFill(fill, data);
          if (countsFill(fill, restoredStats, countingSinceMs)) {
            data.stats.recordFill(fill, origin);
          }
        },
        onPrice: (market, price, publishedAtMs) =>
          data.hub.broadcastPrice(market, price, publishedAtMs),
        onBotOrder: (trader, outcome) => {
          if (!executed(outcome)) return;
          if (outcome.cutAt) data.stats.recordBotOrderCut(outcome.cutAt);
          userOrders.botOrderExecuted();
          data.stats.recordOrder(trader);
          data.stats.recordLatency(outcome.sendToResultMs);
        },
        onBotOrderUnknown: () => data.stats.recordBotOrderUnknown(),
        onBotOrderSettled: (executedAfterAll) => data.stats.recordBotOrderSettled(executedAfterAll),
        onChainStats: (chain) =>
          data.stats.setUserOrders(userOrders.afterChainOrders(chain.orders)),
        onError,
        onRecovered,
        onUnreachable: options.onUnreachable,
      },
    });

  const venue: Venue = {
    markets: () => connected().markets(),
    publishPrice: (market) => connected().publishPrice(market),
    openTrader: (trader) => connected().openTrader(trader),
    deposit: (trader, token, amount) => connected().deposit(trader, token, amount),
    placeOrder: (trader, order) => connected().placeOrder(trader, order),
    cancelAll: (trader, market) => connected().cancelAll(trader, market),
    cancelOrder: (trader, market, orderId) => connected().cancelOrder(trader, market, orderId),
    traderState: (trader) => connected().traderState(trader),
    updateFunding: () => connected().updateFunding(),
    liquidate: (liquidator, target, market) => connected().liquidate(liquidator, target, market),
    unsettledPlaces: (trader) => connected().unsettledPlaces(trader),
    onFill: (listener) => connected().onFill(listener),
  };

  const botVenue = placingOrdersThrough(venue, async (trader, order) => {
    userOrders.botOrderSent();
    try {
      return await connected().placeOrder(trader, order);
    } finally {
      userOrders.botOrderAnswered();
    }
  });

  const botSizes = async (market: MarketConfig) => {
    const info = (await venue.markets()).find((entry) => entry.id === market.id);
    if (!info || info.markPrice === null) {
      throw new Error(`${market.id} has no price on chain yet: the deployment is not set up`);
    }
    const { markPrice, lotSize } = info;
    const lots = (notional: bigint) => roundUpToStep(divScale(notional, markPrice), lotSize);
    return {
      makerLevel: lots(config.ROLLUP_MAKER_LEVEL_NUSD),
      takerMin: lots(config.ROLLUP_TAKER_MIN_NUSD),
      takerMax: lots(config.ROLLUP_TAKER_MAX_NUSD),
      lotSize,
      takerStartingBase: market.kind === "spot" ? config.NOISE_TAKER_STARTING_BASE : 0n,
    };
  };

  const openTheOtherBots = async (): Promise<void> => {
    for (const key of takerKeys) {
      await venue.openTrader(key);
      await venue.deposit(key, "nUSD", config.NOISE_TAKER_STARTING_NUSD);
      await venue.deposit(key, "SOL", config.NOISE_TAKER_STARTING_BASE);
    }
    if (config.LIQUIDATOR_ENABLED) {
      await venue.openTrader(liquidatorTraderKey);
      await venue.deposit(liquidatorTraderKey, "nUSD", config.LIQUIDATOR_STARTING_NUSD);
    }
    const ownSeats: [BotRole[], bigint][] = [
      [exitTraderRoles, EXIT_TRADER_NUSD],
      [isolatedTraderRoles, ISOLATED_TRADER_NUSD],
      [withdrawerRoles, WITHDRAWER_NUSD],
      [vaultDepositorRoles, VAULT_DEPOSITOR_NUSD],
    ];
    for (const [ownRoles, amount] of ownSeats) {
      for (const { key } of ownRoles) {
        await venue.openTrader(key);
        await venue.deposit(key, "nUSD", amount);
      }
    }
    // Quotes a previous run left resting would fill unrecognised as a bot's.
    if (!houseSeatCalls) {
      for (const market of markets) await venue.cancelAll(makerTraderKey(market.id), market.id);
    }
    for (const { key } of roles) data.stats.recordTrader(key);
  };

  const admission = seatLedger ? gateAdmission(config, seatLedger, onError) : null;
  let openDesk: OpenDesk | null = null;
  const theOpenDesk = (): OpenDesk => {
    if (!admission) throw new Error("only mainnet opens accounts through an invite list");
    openDesk ??= connected().openDesk(admission, (line) => onError(line, null), systemClock);
    return openDesk;
  };
  /** Seats settle on a timer while the service is awake, and at each start, with or without traffic. */
  const sweepSeatsWhileAwake = (): void => {
    if (admission) theOpenDesk().startSweeping();
  };
  const viaOpenDesk = async <T>(ask: (desk: OpenDesk) => Promise<T>) => {
    try {
      return await ask(theOpenDesk());
    } catch (error) {
      return refusedWhileStarting(error);
    }
  };

  let fundDesk: FundRequests | null = null;
  const viaDesk = async <T>(ask: (desk: FundRequests) => Promise<T>) => {
    try {
      fundDesk ??= connected().fundDesk(config.FUND_AMOUNT_NUSD, systemClock);
      return fundDesk ? await ask(fundDesk) : NO_FAUCET;
    } catch (error) {
      return refusedWhileStarting(error);
    }
  };
  let publicDescription: PublicDeployment | null = null;

  // Mainnet hands out no funds. It opens accounts for the invited, and nobody else.
  // Only the process that holds the gate key has a desk at all.
  const mainnetDesk = {
    openDesk: {
      prepare: (request: OpenRequest) => viaOpenDesk((desk) => desk.prepare(request)),
      submit: (owner: string, transaction: string, ip: string) =>
        viaOpenDesk((desk) => desk.submit(owner, transaction, ip)),
      prepareMessage: (request: OpenRequest) => viaOpenDesk((desk) => desk.prepareMessage(request)),
      submitSigned: (owner: string, signature: string, expiresAt: number, ip: string) =>
        viaOpenDesk((desk) => desk.submitSigned(owner, signature, expiresAt, ip)),
    },
    seatOccupancy: () => ({
      viewsOpened: admission?.viewsOpened() ?? 0,
      seatCapacity: rollup?.seatCapacity() ?? null,
    }),
  };
  const testDesk = {
    fundDesk: {
      prepare: (owner: string, orderKeys: string[]) =>
        viaDesk((desk) => desk.prepare(owner, orderKeys)),
      submit: (owner: string, transaction: string) =>
        viaDesk((desk) => desk.submit(owner, transaction)),
    },
  };
  const deskRoutes = !deskHere ? {} : mainnet ? mainnetDesk : testDesk;

  return {
    venue,
    botVenue,
    // Only the maker's process has bots to open; the others follow the chain and nothing more.
    botMarkets: makerHere ? markets : [],
    rollupRoutes: {
      ...(quests ? { quests } : {}),
      ...deskRoutes,
      readiness: () => rollup?.readiness() ?? NOT_CONNECTED,
      deployment: () => {
        if (!rollup) return null;
        publicDescription ??= rollup.publicDeployment(
          browserUrlsFor(config, {
            solanaRpcUrl: settings.solanaRpcUrl,
            rollupRpcUrl: settings.rollupRpcUrl,
            rollupWsUrl: settings.rollupWsUrl,
          }),
          config.SIGNED_OWNER_ACTIONS ? "message" : "transaction",
        );
        return publicDescription;
      },
    },
    prepare: async () => {
      if (!networkChecked) {
        await requireNetwork(mainnet, settings.solanaRpcUrl);
        networkChecked = true;
      }
      rollup ??= await connect();
      quests?.start();
      await rollup.follow();
      sweepSeatsWhileAwake();
    },
    resume: async () => {
      await connected().resume();
      sweepSeatsWhileAwake();
    },
    rest: async () => {
      openDesk?.stopSweeping();
      await rollup?.rest();
    },
    botSizes,
    liquidationTargets: () => connected().nextLiquidationTargets(config.LIQUIDATOR_SEATS_PER_TICK),
    afterMakersOpen: makerHere ? openTheOtherBots : async () => {},
    houseProgram: houseSeatCalls
      ? async () => {
          const trader = await connected().programTrader(houseSeatTraderKey);
          const chain = new NextLayoutChain(
            {
              trader,
              programId: new PublicKey(settings.deployment.programId),
              marketIds: programMakerConfigOf(config).markets.map(({ marketId }) => marketId),
              decimalsOfToken: (index) => {
                const token = settings.deployment.tokens.find((entry) => entry.index === index);
                if (!token) throw new Error(`the deployment does not list token ${index}`);
                return token.decimals;
              },
            },
            houseSeatCalls,
          );
          return {
            chain,
            problems: async () => layoutProblems((await chain.facts()).facts),
          };
        }
      : undefined,
    exitTraders:
      exitCalls && exitTraderRoles.length > 0
        ? () =>
            Promise.all(
              exitTraderRoles.map(async ({ key }, at) => ({
                key,
                chain: new NextLayoutExits(
                  await connected().programTrader(key),
                  exitCalls,
                  marketOfBot(at),
                ),
                count: (counter: ExitCounter, by: number) => data.stats.recordExits(counter, by),
              })),
            )
        : undefined,
    isolatedTraders:
      ownSeatCalls && isolatedTraderRoles.length > 0
        ? () =>
            Promise.all(
              isolatedTraderRoles.map(async ({ key }, at) => ({
                key,
                chain: new NextLayoutIsolated(
                  await connected().programTrader(key),
                  ownSeatCalls,
                  marketOfBot(at),
                ),
                count: (counter: IsolatedCounter, by: number) =>
                  data.stats.recordIsolated(counter, by),
              })),
            )
        : undefined,
    withdrawers:
      ownSeatCalls && withdrawerRoles.length > 0
        ? () => {
            const collateral = deployedToken(settings.deployment, COLLATERAL_TOKEN);
            if (!collateral) throw new Error("the deployment lists no collateral token");
            const { faucet } = settings;
            const { validator } = settings.deployment;
            if (!faucet || !validator) {
              throw new Error(
                "withdrawers need the deployment's faucet and validator, to make each owner's token account in the rollup",
              );
            }
            const making = {
              solana: connectionTo(settings.solanaRpcUrl),
              payer: faucet,
              validator: new PublicKey(validator),
            };
            return Promise.all(
              withdrawerRoles.map(async ({ key }, at) => ({
                key,
                chain: new NextLayoutWithdrawals(
                  await connected().programTrader(key),
                  ownSeatCalls,
                  marketOfBot(at),
                  collateral,
                  () => venue.deposit(key, "nUSD", WITHDRAWER_NUSD),
                  making,
                ),
                count: (counter: WithdrawerCounter, by: number) =>
                  data.stats.recordWithdrawals(counter, by),
              })),
            );
          }
        : undefined,
    vaultDepositors:
      ownSeatCalls && vaultDepositorRoles.length > 0
        ? () =>
            Promise.all(
              vaultDepositorRoles.map(async ({ key }, at) => {
                const trader = await connected().programTrader(key);
                return {
                  key,
                  owner: trader.address,
                  chain: new NextLayoutVault(trader, ownSeatCalls, marketOfBot(at)),
                  count: (counter: VaultCounter, by: number) => data.stats.recordVault(counter, by),
                };
              }),
            )
        : undefined,
    needsFundingUpdater: false,
    snapshotExtras: () => ({
      tapeCursors: rollup?.tapeCursors() ?? snapshot?.tapeCursors ?? {},
      stats: data.stats.toStored(),
      userOrderBaseline: userOrders.baseline()?.toString(),
      orderKeyCheckpoints: rollup?.keyCheckpoints() ?? snapshot?.orderKeyCheckpoints ?? {},
    }),
    stop: async () => {
      await quests?.stop();
      openDesk?.stopSweeping();
      await rollup?.stop();
    },
  };
};
