import type { ExitChain, ExitCounter } from "../bots/exit-trader.js";
import type { IsolatedChain, IsolatedCounter } from "../bots/isolated-trader.js";
import type { VaultChain, VaultCounter } from "../bots/vault-depositor.js";
import type { WithdrawerChain, WithdrawerCounter } from "../bots/withdrawer.js";
import type { CandleAggregator } from "../data/candles.js";
import type { SnapshotData } from "../data/snapshot.js";
import type { StatsTracker } from "../data/stats.js";
import type { TapeStore } from "../data/tape-store.js";
import type { MarketConfig } from "../engine/markets.js";
import type { ProgramChain } from "../markets/program-chain.js";
import type { Fill, MarketId, TraderKey, Venue } from "../engine/types.js";
import type { RollupRoutes } from "../http/context.js";
import type { Hub } from "../http/hub.js";

export interface PublicData {
  tape: TapeStore;
  candles: CandleAggregator;
  stats: StatsTracker;
  hub: Hub;
}

export interface BotSizes {
  makerLevel: bigint;
  takerMin: bigint;
  takerMax: bigint;
  lotSize: bigint;
  takerStartingBase: bigint;
}

/** The house seat on the exchange's shared-budget layout, as the program maker reads and calls it. */
export interface HouseProgram {
  chain: ProgramChain;
  /** What the admin has still to do before the maker can quote, each as a plain sentence. Empty when it can run. */
  problems(): Promise<string[]>;
}

/** One exit trader's seat, opened and funded, on the market it trades. */
export interface ExitTraderSeat {
  key: TraderKey;
  chain: ExitChain;
  /** Adds to the public counters. */
  count(counter: ExitCounter, by: number): void;
}

/** One isolated trader's seat, opened and funded, on the market it holds in isolated margin. */
export interface IsolatedTraderSeat {
  key: TraderKey;
  chain: IsolatedChain;
  count(counter: IsolatedCounter, by: number): void;
}

/** One withdrawer's seat, opened and funded, on the market it trades. */
export interface WithdrawerSeat {
  key: TraderKey;
  chain: WithdrawerChain;
  count(counter: WithdrawerCounter, by: number): void;
}

/** One vault depositor's seat, opened and funded, and the owner key the vault knows it by. */
export interface VaultDepositorSeat {
  key: TraderKey;
  owner: string;
  chain: VaultChain;
  count(counter: VaultCounter, by: number): void;
}

/** What differs between the two venues when the service is put together. */
export interface VenueWiring {
  venue: Venue;
  /** The venue as the bots use it, with their orders counted as bot activity. */
  botVenue: Venue;
  rollupRoutes: Partial<RollupRoutes>;
  /** The markets the bots quote and trade on: every market the venue has. */
  botMarkets: readonly MarketConfig[];
  /**
   * Reaches the network and starts following it, before anything else. Safe
   * to repeat after a failure, and the caller does repeat it, with a growing wait.
   */
  prepare(): Promise<void>;
  /** Starts listening to the network again after a rest: the feed. Safe to repeat. */
  resume(): Promise<void>;
  /** Stops all of that. Sends nothing more, and resolves once what was in flight has ended (or a moment later). */
  rest(): Promise<void>;
  botSizes(market: MarketConfig): Promise<BotSizes>;
  liquidationTargets(): TraderKey[];
  /** Runs once every maker is open and funded, before the first bot tick. */
  afterMakersOpen(): Promise<void>;
  /** Opens the house seat for the shared-budget layout. Absent where the venue has no such layout. */
  houseProgram?(): Promise<HouseProgram>;
  /** The exit traders' seats, beside the house seat. Absent where none runs. */
  exitTraders?(): Promise<ExitTraderSeat[]>;
  /** The isolated traders', withdrawers' and vault depositors' seats, beside the house seat. Each absent where none runs. */
  isolatedTraders?(): Promise<IsolatedTraderSeat[]>;
  withdrawers?(): Promise<WithdrawerSeat[]>;
  vaultDepositors?(): Promise<VaultDepositorSeat[]>;
  /**
   * Takes a price from the price source. Absent when the venue's marks are
   * not this service's to set: no price source runs then.
   */
  acceptPricePoint?(market: MarketId, price: bigint, atMs: number): void;
  /** False when the venue advances perpetual funding itself. */
  needsFundingUpdater: boolean;
  snapshotExtras(): Partial<SnapshotData>;
  stop(): Promise<void>;
}

/** A fill that is news: onto the tape, into the candles and out over the websocket. */
export const recordAndBroadcastFill = (fill: Fill, { tape, candles, hub }: PublicData): void => {
  tape.record(fill);
  candles.record(fill);
  hub.broadcastFill(fill);
  const [latestMinute] = candles.candles(fill.market, "1m", 1);
  if (latestMinute) hub.broadcastCandle(fill.market, "1m", latestMinute);
};
