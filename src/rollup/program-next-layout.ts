/**
 * The shared-budget layout of the exchange program, over the order book client package: the
 * builders the house seat and the exit traders sign with, the reads and calls of `ProgramChain`
 * that the maker's adapter needs, and the market an exit trader trades. With `program.ts` it is one of the two modules that import the package; everything
 * else sees plain types.
 */
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import {
  CORE4,
  EXCHANGE_LAYOUT_NEXT,
  Instructions,
  InstructionsV4,
  MARKET_STATUS,
  NEW_CLAIMS,
  ORACLE_HEALTH,
  POOL_PAGE_NUMBERS,
  RISK_ROWS_PER_PAGE,
  SESSION,
  SHARED_BUDGET,
  SIDE,
  VaultInstructionsV4,
  decodeExchange,
  decodeMarket,
  decodeRiskPage,
  decodeRoot4,
  decodeSharedBudget,
  decodeView,
  marketExtAddress,
  marketsWithExt,
  riskRowOf,
  viewOverflow,
  type Exchange,
  type ExitSpec,
  type MarketParams,
  type OrderInput,
  type OrderKeyCall,
  type PlaceOrderV4Call,
  type RiskRow,
  type Root4,
} from "@noirwire/orderbook";
import type { ExitListing, ExitOrder, ExitReplaced } from "../bots/exit-book.js";
import type {
  ExitChain,
  ExitMarket,
  ExitTraderOrder,
  ExitTraderPlaced,
} from "../bots/exit-trader.js";
import {
  type ChainMarketReading,
  type ChainOrderReading,
  type ChainPlacement,
  type ChainPositionReading,
  type ChainReading,
  type ProgramChain,
} from "../markets/program-chain.js";
import { type LayoutFacts } from "../markets/program-layout-check.js";
import { executed } from "./chain-types.js";
import {
  NO_ROOT_RECORD_ERROR,
  isWindingDown,
  newOrderSecret,
  type ProgramTrader,
} from "./program.js";

const MARKET_STATUS_OF: Record<number, ChainMarketReading["status"]> = {
  [MARKET_STATUS.active]: "active",
  [MARKET_STATUS.paused]: "paused",
  [MARKET_STATUS.reduceOnly]: "reduceOnly",
};

/** The program's error numbers for an order the client refused before signing it. */
const ORDER_INVALID_CODE: Record<string, number> = {
  SizeTooSmall: 6034,
  PriceOffTick: 6035,
  NotionalTooSmall: 6036,
};

/** How long a market's public settings are kept before they are read again. */
const SETTINGS_KEPT_MS = 30_000;

/**
 * What a seat signs with on the next layout: the cancels and the sync of its view are the next
 * layout's, and its calls are valued against the pages the root record lists, set by `pages` once
 * they are read.
 */
export class NextLayoutCalls extends Instructions {
  protected readonly next: InstructionsV4;
  private riskPages: number[] = [];
  private poolPages: number[] | undefined;
  private extended: number[] = [];

  constructor(programId: PublicKey) {
    super(programId);
    this.next = new InstructionsV4(programId);
  }

  /** The next layout's accounts: its root record, its risk pages. */
  get nextAddresses(): InstructionsV4["next"] {
    return this.next.next;
  }

  /** The pages the exchange's calls are valued against, and the markets with an extension, as the root record lists them. */
  pages(riskPages: number[], poolPages: number[] | undefined, extended: number[]): void {
    this.riskPages = riskPages;
    this.poolPages = poolPages;
    this.extended = extended;
  }

  /** `call` valued against the risk pages of every perpetual market, with the pool and the market's extension. */
  protected valued(call: OrderKeyCall): PlaceOrderV4Call {
    return {
      ...call,
      riskPages: this.riskPages,
      poolPages: this.poolPages,
      withExt: this.extended.includes(call.marketId),
    };
  }

  override cancelOrder(call: OrderKeyCall, orderSeq: bigint): TransactionInstruction {
    return this.next.cancelOrder({ ...call, poolPages: this.poolPages }, orderSeq);
  }

  override cancelAll(call: OrderKeyCall, maxCancels: number): TransactionInstruction {
    return this.next.cancelAll({ ...call, poolPages: this.poolPages }, maxCancels);
  }

  override syncView(call: OrderKeyCall): TransactionInstruction {
    return this.next.syncView({ ...call, poolPages: this.poolPages });
  }
}

/**
 * What the house seat signs with on the shared-budget layout: an order is a shared order of the
 * seat's budget. `seatedAt` is set once the seat is read.
 */
export class SharedMakerCalls extends NextLayoutCalls {
  private readonly vault: VaultInstructionsV4;
  private seat = -1;

  constructor(programId: PublicKey) {
    super(programId);
    this.vault = new VaultInstructionsV4(programId);
  }

  seatedAt(seat: number): void {
    this.seat = seat;
  }

  override placeOrder(call: OrderKeyCall, order: OrderInput): TransactionInstruction {
    if (this.seat < 0) throw new Error("the house seat has not been read yet");
    return this.vault.placeSharedOrder(this.valued(call), this.seat, order);
  }
}

/** An order that carries take profits and stop losses, which the client hands on to the builder untouched. */
export type OrderWithExits = OrderInput & { exits?: ExitSpec[] };

/**
 * What a seat of its own signs with on the next layout: an order may carry exits, and the cancel
 * of one trigger names the exit by its handle, in place of the kind the client's call carries.
 */
export class ExitTraderCalls extends NextLayoutCalls {
  override placeOrder(call: OrderKeyCall, order: OrderWithExits): TransactionInstruction {
    const { exits, ...plain } = order;
    return this.next.placeOrder(this.valued(call), plain, exits);
  }

  override cancelTrigger(call: OrderKeyCall, handle: number): TransactionInstruction {
    return this.next.cancelTrigger(this.valued(call), BigInt(handle));
  }
}

const perpIdsOf = (root: Root4): number[] =>
  Array.from({ length: 64 }, (_, id) => id).filter((id) => (root.perpMask >> BigInt(id)) & 1n);

const riskPagesOf = (ids: readonly number[]): number[] => [
  ...new Set(ids.map((id) => Math.floor(id / RISK_ROWS_PER_PAGE))),
];

interface Rows {
  root: Root4;
  rows: Map<number, RiskRow>;
}

/**
 * The root record and the risk rows of `marketIds` and of every perpetual market, read through
 * `trader`. The pages they are on are handed to `calls`, which values its calls against them.
 */
const rowsOf = async (
  trader: ProgramTrader,
  marketIds: readonly number[],
  calls: NextLayoutCalls,
): Promise<Rows> => {
  const rootData = await trader.account(calls.nextAddresses.root4);
  if (!rootData) throw new Error(NO_ROOT_RECORD_ERROR);
  const root = decodeRoot4(rootData);
  const riskPages = riskPagesOf(perpIdsOf(root));
  const pages = await Promise.all(
    riskPages.map(async (page) => {
      const data = await trader.account(calls.nextAddresses.riskPage(page));
      if (!data) throw new Error(`risk page ${page} is missing`);
      return decodeRiskPage(data);
    }),
  );
  calls.pages(
    riskPages,
    root.homePages > 0 ? POOL_PAGE_NUMBERS : undefined,
    marketsWithExt(rootData),
  );
  const rows = new Map<number, RiskRow>();
  for (const marketId of new Set([...marketIds, ...perpIdsOf(root)])) {
    const page = pages.find((entry) => entry.page === Math.floor(marketId / RISK_ROWS_PER_PAGE));
    if (page && page.rows[marketId % RISK_ROWS_PER_PAGE])
      rows.set(marketId, riskRowOf(page, marketId));
  }
  return { root, rows };
};

/** A market's public settings, read now through `trader`. */
const marketParamsOf = async (
  trader: ProgramTrader,
  addresses: Instructions["addresses"],
  marketId: number,
): Promise<MarketParams> => {
  const data = await trader.account(addresses.market(marketId));
  if (!data) throw new Error(`market ${marketId} is not on the exchange`);
  return decodeMarket(data).params;
};

interface NextLayoutOptions {
  trader: ProgramTrader;
  programId: PublicKey;
  /** The configured markets, by their ids on chain. */
  marketIds: readonly number[];
  /** The decimals of a token of the deployment, by its index. */
  decimalsOfToken(index: number): number;
}

/** The shared-budget layout as the house seat reads and calls it. */
export class NextLayoutChain implements ProgramChain {
  private readonly addresses: Instructions["addresses"];
  private readonly vault: VaultInstructionsV4;
  private settings = new Map<number, { readAt: number; params: MarketParams }>();

  constructor(
    private readonly options: NextLayoutOptions,
    private readonly calls: SharedMakerCalls,
  ) {
    this.vault = new VaultInstructionsV4(options.programId);
    this.addresses = calls.addresses;
  }

  private async exchange(): Promise<Exchange> {
    const data = await this.options.trader.account(this.addresses.exchange);
    if (!data) throw new Error("the exchange is not on this network");
    return decodeExchange(data);
  }

  private rows(): Promise<Rows> {
    return rowsOf(this.options.trader, this.options.marketIds, this.calls);
  }

  private async params(marketId: number): Promise<MarketParams> {
    const kept = this.settings.get(marketId);
    if (kept && Date.now() - kept.readAt <= SETTINGS_KEPT_MS) return kept.params;
    const params = await marketParamsOf(this.options.trader, this.addresses, marketId);
    this.settings.set(marketId, { readAt: Date.now(), params });
    return params;
  }

  /**
   * The seat as the last syncs left it: collateral and the positions of the four slots from the
   * last view, and the orders of `marketIds`. A sync shows the pool position of its own market
   * alone, so while the pool holds more positions than the syncs of `marketIds` found, every
   * other perpetual market of `perpIds` is synced too: the program counts all of them.
   */
  private async seat(marketIds: readonly number[], perpIds: readonly number[]) {
    const { trader } = this.options;
    const owner = new PublicKey(trader.address);
    const pooled = new Map<number, ChainPositionReading>();
    const orders: ChainOrderReading[] = [];
    const syncOn = async (marketId: number) => {
      if (!(await trader.sync(marketId))) {
        throw new Error(`the sync of the seat's view on market ${marketId} did not run`);
      }
      const data = await trader.account(this.addresses.view(owner));
      if (!data) throw new Error("the seat's view is not readable");
      const overflow = viewOverflow(data);
      if (overflow.position) pooled.set(overflow.position.marketId, overflow.position);
      return { view: decodeView(data), poolCount: overflow.overflowCount };
    };
    let last = null;
    for (const marketId of marketIds) {
      last = await syncOn(marketId);
      const { snapshot } = last.view;
      for (const order of snapshot.orders) {
        orders.push({
          marketId: snapshot.marketId,
          orderSeq: order.sequence,
          side: order.side === SIDE.bid ? "buy" : "sell",
          price: order.price,
          remaining: order.remaining,
        });
      }
    }
    if (last && last.poolCount > pooled.size) {
      for (const marketId of perpIds.filter((id) => !marketIds.includes(id))) {
        last = await syncOn(marketId);
      }
    }
    if (!last) throw new Error("no market was synced, so the seat was not read");
    const positions = new Map(pooled);
    for (const position of last.view.snapshot.seat.positions) {
      positions.set(position.marketId, position);
    }
    return {
      seat: last.view.seatRecorded ? last.view.seat : null,
      collateral: last.view.snapshot.seat.collateral,
      positions: [...positions.values()].map(({ marketId, base, quote, fundingCheckpoint }) => ({
        marketId,
        base,
        quote,
        fundingCheckpoint,
      })),
      orders,
    };
  }

  /** What has to be true on the exchange for the maker to quote, read as plain facts. */
  async facts(): Promise<{ facts: LayoutFacts; showCap: bigint | null }> {
    const { trader, marketIds } = this.options;
    const layoutIsNext = (await this.exchange()).layout === EXCHANGE_LAYOUT_NEXT;
    const owner = new PublicKey(trader.address);
    const viewData = await trader.account(this.addresses.view(owner));
    const view = viewData ? decodeView(viewData) : null;
    const seat = view?.seatRecorded ? view.seat : null;
    const none = {
      layoutIsNext,
      coreOpen: false,
      newClaimsOpen: false,
      sharedBudgetOpen: false,
      seat,
      houseSeat: null,
      budget: "none" as const,
      missingMarkets: [] as number[],
    };
    if (!layoutIsNext) return { facts: none, showCap: null };
    const { root } = await this.rows();
    const budgetData = seat === null ? null : await trader.account(this.vault.budget(seat));
    const budget = budgetData ? decodeSharedBudget(budgetData) : null;
    return {
      facts: {
        layoutIsNext,
        coreOpen: (root.gates & CORE4) !== 0,
        newClaimsOpen: (root.gates & NEW_CLAIMS) !== 0,
        sharedBudgetOpen: (root.gates & SHARED_BUDGET) !== 0,
        seat,
        houseSeat: root.houseSeat,
        budget: budget === null ? "none" : budget.owner.equals(owner) ? "ok" : "other-owner",
        missingMarkets: marketIds.filter((id) => (root.perpMask >> BigInt(id)) % 2n === 0n),
      },
      showCap: budget?.showCap ?? null,
    };
  }

  async read(): Promise<ChainReading> {
    const { trader, marketIds, decimalsOfToken } = this.options;
    const [exchange, nowSeconds, rows] = await Promise.all([
      this.exchange(),
      trader.clockSeconds(),
      this.rows(),
    ]);
    const seatState = await this.seat(marketIds, perpIdsOf(rows.root));
    if (seatState.seat === null) throw new Error("the house seat is not held");
    this.calls.seatedAt(seatState.seat);
    const budgetData = await trader.account(this.vault.budget(seatState.seat));
    if (!budgetData) throw new Error(`seat ${seatState.seat} has no shared budget`);
    const heldMarketIds = seatState.positions
      .filter((position) => position.base !== 0n)
      .map((position) => position.marketId);
    const quotedOrHeld = new Set([...marketIds, ...heldMarketIds]);
    const markets = await Promise.all(
      [...quotedOrHeld].flatMap((marketId) => {
        const row = rows.rows.get(marketId);
        return row ? [this.marketReading(marketId, row, decimalsOfToken)] : [];
      }),
    );
    const guardAccount = exchange.quote.account;
    return {
      nowSeconds,
      exchangePaused: exchange.paused,
      quoteGuardOk:
        guardAccount.equals(PublicKey.default) || exchange.quote.okUntil >= BigInt(nowSeconds),
      showCap: decodeSharedBudget(budgetData).showCap,
      markets,
      collateral: seatState.collateral,
      positions: seatState.positions,
      orders: seatState.orders,
    };
  }

  private async marketReading(
    marketId: number,
    row: RiskRow,
    decimalsOfToken: (index: number) => number,
  ): Promise<ChainMarketReading> {
    const params = await this.params(marketId);
    const status = MARKET_STATUS_OF[row.status] ?? "paused";
    const windingDown =
      status === "paused" &&
      isWindingDown(
        await this.options.trader.account(marketExtAddress(this.options.programId, marketId)),
      );
    return {
      marketId,
      baseLot: params.baseLot,
      baseDecimals: decimalsOfToken(params.baseToken),
      tick: params.tick,
      minSize: params.minSize,
      minNotional: params.minNotional,
      maxOpenOrders: params.maxOpenOrders,
      imBps: row.imBps,
      mmBps: row.mmBps,
      maxPriceAgeSeconds: row.maxPriceAge,
      mark: row.mark,
      publishTimeSeconds: Number(row.publishTime),
      oracleHealthy: row.oracleHealth === ORACLE_HEALTH.healthy,
      status: windingDown ? "windingDown" : status,
      session: row.session === SESSION.closed ? "closed" : "open",
      sessionChangedAtSeconds: Number(row.sessionChangedAt),
      fundingIndex: row.fundingIndex,
    };
  }

  async placeShared(request: {
    marketId: number;
    side: "buy" | "sell";
    price: bigint;
    size: bigint;
  }): Promise<ChainPlacement> {
    const outcome = await this.options.trader.place(request.marketId, {
      side: request.side,
      type: "postOnly",
      price: request.price,
      size: request.size,
      reduceOnly: false,
      secret: newOrderSecret(),
    });
    switch (outcome.status) {
      case "rested":
        if (outcome.orderSeq === undefined) throw new Error("the order rested with no number");
        return { kind: "rested", orderSeq: outcome.orderSeq };
      case "refused":
        return { kind: "would-match" };
      case "failed":
        return {
          kind: "refused",
          code: outcome.programError ?? null,
          detail: outcome.reason ?? "",
        };
      case "invalid":
        return {
          kind: "refused",
          code: ORDER_INVALID_CODE[outcome.reason ?? ""] ?? null,
          detail: outcome.reason ?? "",
        };
      case "filled":
      case "cancelled":
        return {
          kind: "refused",
          code: null,
          detail: `the order did not rest (${outcome.status})`,
        };
      default:
        throw new Error(`the order's outcome is not known (${outcome.status})`);
    }
  }

  async cancel(marketId: number, orderSeq: bigint): Promise<void> {
    await this.options.trader.cancelOrder(marketId, orderSeq);
  }

  async cancelAll(marketId: number): Promise<void> {
    const cancelled = await this.options.trader.cancelAll(marketId);
    if (cancelled === null) throw new Error("the cancel never ran, so the orders may still stand");
  }
}

/** One market of an exit trader's seat on the next layout. */
export class NextLayoutExits implements ExitChain {
  constructor(
    private readonly trader: ProgramTrader,
    private readonly calls: ExitTraderCalls,
    private readonly marketId: number,
  ) {}

  async market(): Promise<ExitMarket> {
    const { marketId } = this;
    const row = (await rowsOf(this.trader, [marketId], this.calls)).rows.get(marketId);
    if (!row) throw new Error(`market ${marketId} has no risk row`);
    const params = await marketParamsOf(this.trader, this.calls.addresses, marketId);
    return {
      mark: row.mark,
      tick: params.tick,
      minSize: params.minSize,
      minNotional: params.minNotional,
    };
  }

  async place(order: ExitTraderOrder): Promise<ExitTraderPlaced> {
    const outcome = await this.trader.place(this.marketId, {
      ...order,
      type: "ioc",
      secret: newOrderSecret(),
    });
    return {
      filled: outcome.filled,
      cut: outcome.cutAt !== undefined,
      ...(outcome.exits ? { exits: outcome.exits } : {}),
      ...(executed(outcome) ? {} : { refused: outcome.reason ?? outcome.status }),
    };
  }

  list(): Promise<ExitListing> {
    return this.trader.listExits(this.marketId);
  }

  replace(handle: bigint, exit: ExitOrder): Promise<ExitReplaced> {
    return this.trader.replaceExit(this.marketId, handle, exit);
  }

  cancel(handle: bigint): Promise<boolean> {
    return this.trader.cancelExit(this.marketId, handle);
  }

  cancelAll(): Promise<number> {
    return this.trader.cancelExits(this.marketId);
  }
}
