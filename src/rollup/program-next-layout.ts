/**
 * The shared-budget layout of the exchange program, over the order book client package: the
 * builders the house seat and the bots of their own seats sign with, the reads and calls of
 * `ProgramChain` that the maker's adapter needs, and what an exit trader, an isolated trader, a
 * withdrawer and a vault depositor reach of their seats. With `program.ts` it is one of the two
 * modules that import the package; everything else sees plain types.
 */
import {
  type Connection,
  type Keypair,
  PublicKey,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  CORE4,
  EXCHANGE_LAYOUT_NEXT,
  GROUP_CAPS,
  GROUP_WAIT,
  ISOLATED_MARGIN,
  Instructions,
  InstructionsV4,
  MARKET_KIND,
  MARKET_STATUS,
  MIN_PROFIT_WAIT,
  NEW_CLAIMS,
  ORACLE_HEALTH,
  POOL_PAGE_NUMBERS,
  PROFIT_WAIT,
  RISK_ROWS_PER_PAGE,
  SESSION,
  SHARED_BUDGET,
  SIDE,
  SIDECAR_PREFIX_LEN,
  SIDECAR_ROW_LEN,
  SIZING,
  TransactionFailed,
  VAULT,
  VIEW_SEAT_AT,
  VaultInstructionsV4,
  associatedTokenAddress,
  decodeExchange,
  decodeMarket,
  decodeRiskPage,
  decodeRoot4,
  decodeSharedBudget,
  decodeVault,
  decodeView,
  doorAdmits,
  groupOf,
  isIsolated,
  isolatedMaskAt,
  lossSettingsOf,
  marketExtAddress,
  marketsWithExt,
  maxRemovable,
  riskRowOf,
  rollupBalanceStep,
  rollupBalanceTransaction,
  vaultEntryOf,
  viewBucketCash,
  viewOverflow,
  type CustodyToken,
  type Exchange,
  type ExitSpec,
  type MarketParams,
  type OrderInput,
  type OrderKeyCall,
  type PlaceOrderV4Call,
  type RiskRow,
  type Root4,
  type ValuedCall,
  type VaultState,
} from "@noirwire/orderbook";
import type { ExitListing, ExitOrder, ExitReplaced } from "../bots/exit-book.js";
import type { ExitChain, ExitTraderOrder, ExitTraderPlaced } from "../bots/exit-trader.js";
import type {
  BucketMoved,
  IsolatedChain,
  IsolatedMarket,
  IsolatedSeat,
  ModeSwitched,
} from "../bots/isolated-trader.js";
import type { TakerMarket, TakerOrder, TakerPlaced } from "../bots/taker-order.js";
import type {
  VaultCalled,
  VaultChain,
  VaultEntryReading,
  VaultReading,
} from "../bots/vault-depositor.js";
import type {
  Deposited,
  WalletMade,
  WithdrawerChain,
  WithdrawerMarket,
  WithdrawerReading,
  Withdrawn,
} from "../bots/withdrawer.js";
import { maxBigInt } from "../engine/money.js";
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
import { delegatedTo, delegationRecordOf, ephemeralBalanceOf } from "./ephemeral-balance.js";
import {
  type CustodyTokenRef,
  NO_ROOT_RECORD_ERROR,
  custodyTokenOf,
  isWindingDown,
  newOrderSecret,
  type ProgramTrader,
} from "./program.js";
import {
  ISOLATED_BUCKET_SHORT_ERROR,
  PROFIT_WAITING_ERROR,
  VAULT_NOTHING_PENDING_ERROR,
  programErrorLabel,
} from "./program-errors.js";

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
  protected riskPages: number[] = [];
  protected poolPages: number[] | undefined;
  private extended: number[] = [];
  private perps: readonly number[] = [];

  constructor(programId: PublicKey) {
    super(programId);
    this.next = new InstructionsV4(programId);
  }

  /** The next layout's accounts: its root record, its risk pages. */
  get nextAddresses(): InstructionsV4["next"] {
    return this.next.next;
  }

  /** The pages the exchange's calls are valued against, the markets with an extension and the perpetual markets, as the root record lists them. */
  pages(
    riskPages: number[],
    poolPages: number[] | undefined,
    extended: number[],
    perps: readonly number[],
  ): void {
    this.riskPages = riskPages;
    this.poolPages = poolPages;
    this.extended = extended;
    this.perps = perps;
  }

  /**
   * `call` valued against the risk pages of every perpetual market, or on a spot market against
   * the page of its own row alone, with the pool and the market's extension.
   */
  protected valued(call: OrderKeyCall): PlaceOrderV4Call {
    return {
      ...call,
      riskPages: this.perps.includes(call.marketId) ? this.riskPages : riskPagesOf([call.marketId]),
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

const COLLATERAL_ASSET = { collateral: true } as const;

/**
 * What a seat of its own signs with on the next layout beyond its orders: a deposit from and a
 * withdrawal to the owner's wallet, and the vault's calls, each valued against the pages the root
 * record lists. A payment of collateral names the seat's principal once the pool is on, as the
 * program asks of every one then. The isolated margin calls are the client's own.
 */
export class OwnSeatCalls extends ExitTraderCalls {
  private readonly vaultCalls: VaultInstructionsV4;

  constructor(programId: PublicKey) {
    super(programId);
    this.vaultCalls = new VaultInstructionsV4(programId);
  }

  get vault(): PublicKey {
    return this.vaultCalls.vault;
  }

  private get poolOn(): boolean {
    return this.poolPages !== undefined;
  }

  private get valuedPages(): ValuedCall {
    return { riskPages: this.riskPages, poolPages: this.poolPages };
  }

  depositFromWallet(
    owner: PublicKey,
    wallet: PublicKey,
    token: CustodyToken,
    amount: bigint,
  ): TransactionInstruction {
    return this.next.deposit(owner, wallet, token, owner, COLLATERAL_ASSET, amount, this.poolOn);
  }

  withdrawToWallet(
    owner: PublicKey,
    wallet: PublicKey,
    token: CustodyToken,
    amount: bigint,
  ): TransactionInstruction {
    return this.next.withdraw(
      owner,
      wallet,
      token,
      COLLATERAL_ASSET,
      amount,
      this.riskPages,
      this.poolPages,
      this.poolOn,
    );
  }

  requestVaultDeposit(owner: PublicKey, seat: number, amount: bigint): TransactionInstruction {
    return this.vaultCalls.requestDeposit(owner, seat, amount, this.valuedPages);
  }

  requestVaultWithdraw(owner: PublicKey, shares: bigint): TransactionInstruction {
    return this.vaultCalls.requestWithdraw(owner, shares);
  }

  closeVaultEpoch(payer: PublicKey): TransactionInstruction {
    return this.vaultCalls.closeEpoch(payer, this.valuedPages);
  }

  claimFromVault(owner: PublicKey, seat: number): TransactionInstruction {
    return this.vaultCalls.claim(owner, seat);
  }
}

const perpIdsOf = (root: Root4): number[] =>
  Array.from({ length: 64 }, (_, id) => id).filter((id) => (root.perpMask >> BigInt(id)) & 1n);

const riskPagesOf = (ids: readonly number[]): number[] => [
  ...new Set(ids.map((id) => Math.floor(id / RISK_ROWS_PER_PAGE))),
];

interface Rows {
  root: Root4;
  rootData: Uint8Array;
  rows: Map<number, RiskRow>;
  /** The stamp of the page each row is on (`RiskPage.wideAt`), by market id. */
  wideAt: Map<number, number>;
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
    perpIdsOf(root),
  );
  const rows = new Map<number, RiskRow>();
  const wideAt = new Map<number, number>();
  for (const marketId of new Set([...marketIds, ...perpIdsOf(root)])) {
    const page = pages.find((entry) => entry.page === Math.floor(marketId / RISK_ROWS_PER_PAGE));
    if (page && page.rows[marketId % RISK_ROWS_PER_PAGE]) {
      rows.set(marketId, riskRowOf(page, marketId));
      wideAt.set(marketId, page.wideAt);
    }
  }
  return { root, rootData, rows, wideAt };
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

  async market(): Promise<TakerMarket> {
    const { marketId } = this;
    const row = rowOf(await rowsOf(this.trader, [marketId], this.calls), marketId);
    return takerMarketOf(this.trader, this.calls.addresses, marketId, row);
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

/** A profit wait that ends this soon is taken as over: a call sent now may run after it. */
const PROFIT_WAIT_MARGIN_SECONDS = 60;
/** Where a token account's balance sits in its bytes. */
const TOKEN_ACCOUNT_AMOUNT_AT = 64;

const gatesOpen = (root: Root4, gates: number): boolean => (root.gates & gates) === gates;

/** How a log line names the program's refusal of a call, by its error number. */
const refusalLabel = (code: number | null): string =>
  code === null ? "program error, unnumbered" : programErrorLabel(code);

/** The error number of the program's refusal of a keyed call; anything else is thrown on. */
const keyedRefusal = (error: unknown): number | null => {
  if (error instanceof TransactionFailed) return error.code;
  throw error;
};

/** One immediate-or-cancel order through `trader`, its outcome waited for when the client could not tell it in time. */
const takeOn = async (
  trader: ProgramTrader,
  marketId: number,
  order: TakerOrder,
): Promise<TakerPlaced> => {
  const sent = await trader.place(marketId, { ...order, type: "ioc", secret: newOrderSecret() });
  const outcome = sent.status === "unknown" && sent.settled ? await sent.settled : sent;
  return {
    filled: outcome.filled,
    notional: outcome.filledNotional ?? 0n,
    fee: outcome.fee ?? 0n,
    cut: outcome.cutAt !== undefined,
    ...(executed(outcome) ? {} : { refused: outcome.reason ?? outcome.status }),
  };
};

interface HeldPosition {
  base: bigint;
  quote: bigint;
  fundingCheckpoint: bigint;
  openBidLots: bigint;
  openAskLots: bigint;
  /** In an inline slot the seat holds in isolated margin. */
  isolated: boolean;
}

/** The seat's slot on `marketId` as view bytes `data` hold it, inline or in the pool; null when it holds none there. */
const heldOn = (data: Uint8Array, marketId: number): HeldPosition | null => {
  const inline = decodeView(data).snapshot.seat.positions.find(
    (position) => position.marketId === marketId,
  );
  const held = inline ?? viewOverflow(data).position;
  if (!held || held.marketId !== marketId) return null;
  return {
    base: held.base,
    quote: held.quote,
    fundingCheckpoint: held.fundingCheckpoint,
    openBidLots: held.openBidLots,
    openAskLots: held.openAskLots,
    isolated: inline !== undefined && isIsolated(inline, isolatedMaskAt(data, VIEW_SEAT_AT)),
  };
};

/** The view bytes of `trader`'s seat after a sync on `marketId`, which writes the seat and that market's slot into it. */
const syncedView = async (
  trader: ProgramTrader,
  calls: NextLayoutCalls,
  marketId: number,
): Promise<Buffer> => {
  if (!(await trader.sync(marketId))) {
    throw new Error(`the sync of the seat's view on market ${marketId} did not run`);
  }
  const data = await trader.account(calls.addresses.view(new PublicKey(trader.address)));
  if (!data) throw new Error("the seat's view is not readable");
  return data;
};

const rowOf = (rows: Rows, marketId: number): RiskRow => {
  const row = rows.rows.get(marketId);
  if (!row) throw new Error(`market ${marketId} has no risk row`);
  return row;
};

/** The market as a taker sizes and prices its orders: the row's mark and the market's own tick and minimums. */
const takerMarketOf = async (
  trader: ProgramTrader,
  addresses: Instructions["addresses"],
  marketId: number,
  row: RiskRow,
): Promise<TakerMarket> => {
  const { tick, minSize, minNotional } = await marketParamsOf(trader, addresses, marketId);
  return { mark: row.mark, tick, minSize, minNotional };
};

/** Whether the market's mark may act at `nowSeconds`: its session open, not paused, healthy, not wound down and freshly priced. */
const mayAct = (row: RiskRow, nowSeconds: number): boolean => {
  const age = BigInt(nowSeconds) - row.publishTime;
  return (
    row.session !== SESSION.closed &&
    row.status !== MARKET_STATUS.paused &&
    row.oracleHealth === ORACLE_HEALTH.healthy &&
    row.woundDown === 0 &&
    row.mark > 0n &&
    age >= 0n &&
    age <= BigInt(row.maxPriceAge)
  );
};

/**
 * What the profit wait holds back now, and still will a minute from now: a withdrawal above the
 * principal from every seat (`wide`), or from a seat bound to a group of `waiting`, bit `g` for
 * group `g`.
 */
interface ProfitWaitScope {
  wide: boolean;
  waiting: number;
}

const NO_PROFIT_WAIT: ProfitWaitScope = { wide: false, waiting: 0 };

/** Where a seat's row of the sidecar keeps its flags, and the flag bit its wait bits start at. */
const SIDECAR_FLAGS_AT = 122;
const WAIT_BITS_SHIFT = 5;

/** Seat `seat`'s wait bits, bit `g` for group `g`, in sidecar bytes `data`; null where they hold no row for it. */
const waitBitsOf = (data: Uint8Array, seat: number): number | null => {
  const flags = data[SIDECAR_PREFIX_LEN + seat * SIDECAR_ROW_LEN + SIDECAR_FLAGS_AT];
  return flags === undefined ? null : flags >> WAIT_BITS_SHIFT;
};

/** Whether the market of `row` is unsettled at `nowSeconds`: its incident open, a shortfall or a debt that waits recorded on it, or a debt owed while its mark may not act. */
const unsettledAt = (row: RiskRow, nowSeconds: number): boolean =>
  row.incidentOpen !== 0 ||
  row.uncoveredShortfall > 0n ||
  row.debtWaits !== 0 ||
  (row.owing !== 0 && !mayAct(row, nowSeconds));

/** Whether a wait of `wait` seconds from `since` still runs a minute after `nowSeconds`. */
const waitsFrom = (since: bigint, nowSeconds: number, wait: bigint): boolean =>
  BigInt(nowSeconds + PROFIT_WAIT_MARGIN_SECONDS) < since + wait;

/**
 * The exchange-wide wait: every seat waits while any market records a shortfall or a perpetual
 * market is unsettled or its price source unhealthy, and until the wait has passed since the last
 * one settled.
 */
const exchangeWaitAt = (rows: Rows, nowSeconds: number, wait: bigint): boolean => {
  const perps = perpIdsOf(rows.root).flatMap((id) => {
    const row = rows.rows.get(id);
    return row ? [row] : [];
  });
  const unsettled =
    [...rows.rows.values()].some((row) => row.uncoveredShortfall > 0n) ||
    perps.some((row) => unsettledAt(row, nowSeconds) || row.oracleHealth !== ORACLE_HEALTH.healthy);
  if (unsettled) return true;
  const lastSettled = perps.reduce((latest, row) => maxBigInt(latest, row.settledAt), 0n);
  return waitsFrom(lastSettled, nowSeconds, wait);
};

/**
 * The group wait, while `GROUP_WAIT` is open: every seat waits while a perpetual market is
 * unsettled, and until the wait has passed since its page's stamp; a group waits while one of its
 * perpetual markets is unsettled, and until the wait has passed since that market last settled.
 */
const groupWaitAt = (rows: Rows, nowSeconds: number, wait: bigint): ProfitWaitScope => {
  const scope = { ...NO_PROFIT_WAIT };
  for (const id of perpIdsOf(rows.root)) {
    const row = rows.rows.get(id);
    if (!row || row.kind !== MARKET_KIND.perp) continue;
    const unsettled = unsettledAt(row, nowSeconds);
    const stamp = BigInt(rows.wideAt.get(id) ?? 0);
    scope.wide ||= unsettled || waitsFrom(stamp, nowSeconds, wait);
    if (unsettled || waitsFrom(row.settledAt, nowSeconds, wait)) {
      scope.waiting |= 1 << groupOf(row.assetClass);
    }
  }
  return scope;
};

/** What the profit wait holds back, as the root record and the perpetual markets' rows show it. */
const profitWaitAt = (rows: Rows, nowSeconds: number): ProfitWaitScope => {
  if (!gatesOpen(rows.root, PROFIT_WAIT | GROUP_CAPS | SIZING)) return NO_PROFIT_WAIT;
  const wait = BigInt(Math.max(lossSettingsOf(rows.rootData).profitWait, MIN_PROFIT_WAIT));
  if (gatesOpen(rows.root, GROUP_WAIT)) return groupWaitAt(rows, nowSeconds, wait);
  return { wide: exchangeWaitAt(rows, nowSeconds, wait), waiting: 0 };
};

/** One market of an isolated trader's seat on the next layout. */
export class NextLayoutIsolated implements IsolatedChain {
  constructor(
    private readonly trader: ProgramTrader,
    private readonly calls: OwnSeatCalls,
    private readonly marketId: number,
  ) {}

  async market(): Promise<IsolatedMarket> {
    const { marketId } = this;
    const rows = await rowsOf(this.trader, [marketId], this.calls);
    const row = rowOf(rows, marketId);
    return {
      ...(await takerMarketOf(this.trader, this.calls.addresses, marketId, row)),
      imBps: row.imBps,
      fundingIndex: row.fundingIndex,
      isolatedOpen: gatesOpen(rows.root, ISOLATED_MARGIN | NEW_CLAIMS | CORE4),
    };
  }

  /** The seat after a sync on the market: the bucket's cash is the one the sync wrote, valued at the row's mark. */
  async seat(): Promise<IsolatedSeat> {
    const { marketId } = this;
    const row = rowOf(await rowsOf(this.trader, [marketId], this.calls), marketId);
    const data = await syncedView(this.trader, this.calls, marketId);
    const held = heldOn(data, marketId);
    const written = viewBucketCash(data);
    const isolated = held?.isolated ?? false;
    const bucket = isolated && written?.marketId === marketId ? written.cash : 0n;
    const base = held?.base ?? 0n;
    const quote = held?.quote ?? 0n;
    const removable =
      held && isolated
        ? maxRemovable(
            {
              cash: bucket,
              base,
              quote,
              unpaidFunding: base * (row.fundingIndex - held.fundingCheckpoint),
            },
            row.mark,
            BigInt(row.imBps),
            { openBidLots: held.openBidLots, openAskLots: held.openAskLots },
          )
        : 0n;
    return {
      collateral: decodeView(data).snapshot.seat.collateral,
      base,
      quote,
      isolated,
      bucket,
      removable,
    };
  }

  async setMode(isolated: boolean): Promise<ModeSwitched> {
    try {
      await this.trader.setMarginMode(this.marketId, isolated);
      return { switched: true };
    } catch (error) {
      return { refused: refusalLabel(keyedRefusal(error)) };
    }
  }

  async move(amount: bigint): Promise<BucketMoved> {
    try {
      const result = await this.trader.moveIsolated(this.marketId, amount);
      return { cash: BigInt.asIntN(64, result.filled) };
    } catch (error) {
      const code = keyedRefusal(error);
      return { refused: refusalLabel(code), bucketShort: code === ISOLATED_BUCKET_SHORT_ERROR };
    }
  }

  place(order: TakerOrder): Promise<TakerPlaced> {
    return takeOn(this.trader, this.marketId, order);
  }
}

/** What makes the owner's token account in the rollup on Solana: the connection, who pays and the rollup's validator. */
export interface BalanceMaking {
  solana: Connection;
  payer: Keypair;
  validator: PublicKey;
}

const SEALED_BALANCE_WAIT =
  "the exchange's custody is sealed, so the account is made by the owner's first deposit from Solana, which this service does not send";
const DELEGATED_BALANCE_WAIT =
  "the owner's balance is delegated to the rollup, which has yet to show it";

/** One market of a withdrawer's seat on the next layout, and the owner's wallet for the collateral beside it. */
export class NextLayoutWithdrawals implements WithdrawerChain {
  private readonly token: CustodyToken;
  private readonly wallet: PublicKey;

  constructor(
    private readonly trader: ProgramTrader,
    private readonly calls: OwnSeatCalls,
    private readonly marketId: number,
    token: CustodyTokenRef,
    /** Tops the seat's collateral up from the faucet. */
    readonly topUp: () => Promise<void>,
    private readonly making: BalanceMaking,
  ) {
    this.token = custodyTokenOf(token);
    this.wallet = associatedTokenAddress(new PublicKey(trader.address), this.token.mint);
  }

  async market(): Promise<WithdrawerMarket> {
    const { marketId } = this;
    const row = rowOf(await rowsOf(this.trader, [marketId], this.calls), marketId);
    return {
      ...(await takerMarketOf(this.trader, this.calls.addresses, marketId, row)),
      fundingIndex: row.fundingIndex,
    };
  }

  async read(): Promise<WithdrawerReading> {
    const rows = await rowsOf(this.trader, [this.marketId], this.calls);
    const nowSeconds = await this.trader.clockSeconds();
    const exchange = await this.trader.account(this.calls.addresses.exchange);
    const data = await syncedView(this.trader, this.calls, this.marketId);
    const held = heldOn(data, this.marketId);
    const wallet = await this.trader.account(this.wallet);
    const paused = !exchange || decodeExchange(exchange).paused;
    return {
      collateral: decodeView(data).snapshot.seat.collateral,
      base: held?.base ?? 0n,
      quote: held?.quote ?? 0n,
      wallet:
        wallet && wallet.length >= TOKEN_ACCOUNT_AMOUNT_AT + 8
          ? wallet.readBigUInt64LE(TOKEN_ACCOUNT_AMOUNT_AT)
          : null,
      profitWaits: paused ? false : await this.profitWaits(profitWaitAt(rows, nowSeconds), data),
    };
  }

  /** Whether `scope` holds the seat of view bytes `view` back; null while only groups wait and its wait bits cannot be read. */
  private async profitWaits(scope: ProfitWaitScope, view: Uint8Array): Promise<boolean | null> {
    if (scope.wide || scope.waiting === 0) return scope.wide;
    const bits = await this.waitBits(view);
    return bits === null ? null : (bits & scope.waiting) !== 0;
  }

  /** The wait bits of the seat of view bytes `view`; null when the view records no seat or the sidecar cannot be read here, as a sealed one cannot. */
  private async waitBits(view: Uint8Array): Promise<number | null> {
    const { seat, seatRecorded } = decodeView(view);
    if (!seatRecorded) return null;
    const sidecar = await this.trader.account(this.calls.nextAddresses.sidecar);
    return sidecar === null ? null : waitBitsOf(sidecar, seat);
  }

  /**
   * On public custody, sends the SDK's transaction that makes the owner's balance on Solana and
   * delegates it to the rollup, the faucet paying and signing alone. On sealed custody only
   * the first deposit's own move from Solana makes it, so nothing is sent here.
   */
  async makeWallet(): Promise<WalletMade> {
    const { mint } = this.token;
    const exchange = await this.trader.account(this.calls.addresses.exchange);
    const listed = exchange && decodeExchange(exchange).tokens.find((t) => t.mint.equals(mint));
    if (!listed) throw new Error("the exchange does not list the collateral token");
    if (listed.custodyVisibility !== "public") return { waits: SEALED_BALANCE_WAIT };
    const { solana, payer, validator } = this.making;
    const owner = new PublicKey(this.trader.address);
    const balance = ephemeralBalanceOf(owner, mint);
    const [onSolana, record] = await solana.getMultipleAccountsInfo([
      balance,
      delegationRecordOf(balance),
    ]);
    const step = rollupBalanceStep(Boolean(onSolana), delegatedTo(record ?? null), validator);
    if (step === "wait") return { waits: DELEGATED_BALANCE_WAIT };
    const made = rollupBalanceTransaction(step, { payer: payer.publicKey, owner, mint, validator });
    await this.trader.sendOnSolana(solana, made, payer);
    return { made: true };
  }

  async deposit(amount: bigint): Promise<Deposited> {
    const called = await this.trader.ownerCall((owner) =>
      this.calls.depositFromWallet(owner, this.wallet, this.token, amount),
    );
    return "refused" in called ? { refused: refusalLabel(called.refused) } : { landed: true };
  }

  async withdraw(amount: bigint): Promise<Withdrawn> {
    const called = await this.trader.ownerCall((owner) =>
      this.calls.withdrawToWallet(owner, this.wallet, this.token, amount),
    );
    return "refused" in called
      ? {
          refused: refusalLabel(called.refused),
          profitWaiting: called.refused === PROFIT_WAITING_ERROR,
        }
      : { landed: true };
  }

  place(order: TakerOrder): Promise<TakerPlaced> {
    return takeOn(this.trader, this.marketId, order);
  }
}

const NO_ENTRY: VaultEntryReading = {
  shares: 0n,
  pendingDeposit: 0n,
  pendingWithdraw: 0n,
  claim: 0n,
};

/** Why nobody can use the vault, or null when it is open for business. */
const vaultClosedBy = (root: Root4, vault: VaultState | null): string | null => {
  if (!gatesOpen(root, VAULT | NEW_CLAIMS | CORE4)) {
    return "the exchange keeps its vault gate closed";
  }
  if (!vault) return "the exchange has no vault account";
  if (!vault.ready) return "the vault is not set up";
  if (vault.totalShares === 0n) return "the vault holds no shares: it is not bootstrapped";
  return null;
};

/** The maker vault as a vault depositor's seat on the next layout reaches it. Its calls are the owner's own. */
export class NextLayoutVault implements VaultChain {
  private readonly owner: PublicKey;
  private seat: number | null = null;

  constructor(
    private readonly trader: ProgramTrader,
    private readonly calls: OwnSeatCalls,
    /** Any market: a sync on it brings the seat's view of its collateral up to date. */
    private readonly syncMarketId: number,
  ) {
    this.owner = new PublicKey(trader.address);
  }

  async read(): Promise<VaultReading> {
    const { root } = await rowsOf(this.trader, [], this.calls);
    const nowSeconds = await this.trader.clockSeconds();
    const data = await this.trader.account(this.calls.vault);
    const vault = data ? decodeVault(data) : null;
    const closed = vaultClosedBy(root, vault);
    const reading = {
      closed,
      admits: vault !== null && doorAdmits(vault, this.owner),
      epoch: vault?.epoch ?? 0,
      totalShares: vault?.totalShares ?? 0n,
      equity: vault?.equity ?? 0n,
      priced: vault?.priced ?? 0n,
      paidOut: vault?.paidOut ?? 0n,
      minDeposit: vault?.minDeposit ?? 0n,
      nextCutoff: Number(vault?.nextCutoff ?? 0n),
      nowSeconds,
      entry: NO_ENTRY,
      collateral: 0n,
    };
    if (closed !== null || !vault) return reading;
    const view = await syncedView(this.trader, this.calls, this.syncMarketId);
    const decoded = decodeView(view);
    this.seat = decoded.seatRecorded ? decoded.seat : null;
    const entry = vaultEntryOf(vault, this.owner);
    return {
      ...reading,
      entry: entry
        ? {
            shares: entry.shares,
            pendingDeposit: entry.pendingDeposit,
            pendingWithdraw: entry.pendingWithdraw,
            claim: entry.claim,
          }
        : NO_ENTRY,
      collateral: decoded.snapshot.seat.collateral,
    };
  }

  private seatOf(): number {
    if (this.seat === null) throw new Error("the depositor's view records no seat");
    return this.seat;
  }

  private async called(build: (owner: PublicKey) => TransactionInstruction): Promise<VaultCalled> {
    const called = await this.trader.ownerCall(build);
    return "refused" in called
      ? {
          refused: refusalLabel(called.refused),
          nothingPending: called.refused === VAULT_NOTHING_PENDING_ERROR,
        }
      : { ran: true };
  }

  async requestDeposit(amount: bigint): Promise<VaultCalled> {
    const seat = this.seatOf();
    return this.called((owner) => this.calls.requestVaultDeposit(owner, seat, amount));
  }

  requestWithdraw(shares: bigint): Promise<VaultCalled> {
    return this.called((owner) => this.calls.requestVaultWithdraw(owner, shares));
  }

  closeEpoch(): Promise<VaultCalled> {
    return this.called((payer) => this.calls.closeVaultEpoch(payer));
  }

  async claim(): Promise<VaultCalled> {
    const seat = this.seatOf();
    return this.called((owner) => this.calls.claimFromVault(owner, seat));
  }
}
