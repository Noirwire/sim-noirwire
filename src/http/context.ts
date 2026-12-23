import type { Activity } from "../activity/activity.js";
import type { Config } from "../config/config.js";
import type { CandleAggregator } from "../data/candles.js";
import type { FundLedger } from "../data/fund-ledger.js";
import type { StatsTracker } from "../data/stats.js";
import type { TapeStore } from "../data/tape-store.js";
import type { Clock } from "../engine/clock.js";
import type { Venue } from "../engine/types.js";
import type { CurveBook } from "../markets/curve-book.js";
import type { QuestService } from "../quests/quest-service.js";
import type { StartUp } from "../scheduling/start-up.js";
import type { DepositSponsorDesk } from "../rollup/deposit-sponsor.js";
import type { FundRequests } from "../rollup/fund-desk.js";
import type { OpenRequests, SignedOpenRequests } from "../rollup/open-desk.js";
import type { PublicDeployment } from "../rollup/public-deployment.js";
import type { Readiness } from "../rollup/rollup-venue.js";
import type { Hub } from "./hub.js";

export interface SeatOccupancy {
  /** Views the gate opened that the rollup confirmed. */
  viewsOpened: number;
  /** The seats the exchange's ledger can hold; null until the exchange has been read. */
  seatCapacity: number | null;
}

/** VENUE=rollup only: what the routes need of the on-chain venue. */
export interface RollupRoutes {
  /** Opens and funds a user's account on chain. */
  fundDesk: FundRequests;
  /** Mainnet only: opens an account for an invited user, and funds nothing. */
  openDesk: OpenRequests & Partial<SignedOpenRequests>;
  /**
   * Mainnet only: the occupancy gauge. The gate records the views it opened and never sees one
   * closed, so `viewsOpened` is an upper bound on the seats held. Compare it with `seatCapacity`.
   */
  seatOccupancy: () => SeatOccupancy;
  /** Present only when the MagicBlock quest settings are all set. */
  quests: QuestService;
  /** Whether the service is connected, pricing and funded. */
  readiness: () => Readiness;
  /** What a browser needs to trade on the program directly, or null until the service has connected. */
  deployment: () => PublicDeployment | null;
}

/** Where a route reports what went wrong that its caller is not told. */
export interface RouteProblems {
  onError(what: string, error: unknown): void;
  onRecovered(what: string): void;
}

export interface AppContext extends Partial<RollupRoutes> {
  config: Config;
  /** The service's problem log. Without it a route's unexpected failures are not logged. */
  problems?: RouteProblems;
  venue: Venue;
  /** Tells the markets route the time for each market's session; the system clock when absent. */
  clock?: Clock;
  tape: TapeStore;
  candles: CandleAggregator;
  stats: StatsTracker;
  fundLedger: FundLedger;
  hub: Hub;
  /** Present only when PUBLISH_PRICE_CURVE is on. */
  curves?: CurveBook;
  /** Present only when DEPOSIT_SPONSOR_SECRET_KEY_FILE is set and this process serves the account desk. */
  depositSponsor?: DepositSponsorDesk;
  /** Whether anybody wants the service to be busy. */
  activity: Activity;
  /** VENUE=rollup only: the one-time work that has to finish before the service is useful. */
  startUp?: Pick<StartUp, "ready" | "problem">;
  /** Whether the makers are quoting under a working hedge; absent until the bots are open. */
  trading?: () => { ready: boolean; reason?: string };
  /** Trading readiness while asleep: not ready only for a hedge position left open with no maker to manage it. */
  tradingWhileAsleep?: () => { ready: boolean; reason?: string };
}
