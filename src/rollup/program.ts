/**
 * One of the two modules that import the order book client package; the other
 * is `program-next-layout.ts`. Everything else in this service sees the plain
 * types of `chain-types.ts` and `program-chain.ts`, so a new client release is
 * an edit to these two files and nothing else.
 */
import { createHash, createPrivateKey, sign } from "node:crypto";
import {
  type Connection,
  Keypair,
  PublicKey,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  EXCHANGE_LAYOUT_NEXT,
  EXIT_KIND,
  EXIT_VIEW_FLAG,
  EXIT_WHOLE,
  HOME_PAGES_ON,
  INSURANCE_SEAT,
  Instructions,
  InstructionsV4,
  LIQUIDATION_STATUS,
  MARKET_KIND,
  MARKET_STATUS,
  MAX_COMPUTE_UNITS,
  MarketReader,
  ORACLE_HEALTH,
  ORDER_TYPE,
  OrderInvalid,
  OrderKeyManager,
  OrderKeysRecovering,
  OutcomeUnknown,
  REUSE_COOLDOWN_MS,
  parseOrderKeyCheckpoint,
  RESULT_STATUS,
  SIDE,
  TRIGGER_RESULT_KIND,
  TraderClient,
  TransactionFailed,
  associatedTokenAddress,
  clockOf,
  decodeExchange,
  decodeMarket,
  decodeMarketExt,
  decodeRoot4,
  decodeView,
  globalSocket,
  marketExtAddress,
  openSignedTransaction,
  ownFills,
  ownerActionMessage,
  ownerExpiry,
  randomSecret,
  sendAndConfirm,
  signed,
  verifyOwnerSignature,
  viewOverflow,
  websocketUrl,
  type Exchange,
  type ExitLine,
  type ExitSpec,
  type OwnerMessageForm,
  type MarketParams,
  type OrderResult,
  type PriceFeed,
  type Settled,
  type Stats,
  type Tape,
  type TapeFill,
  type Timing,
  type View,
} from "@noirwire/orderbook";
import type {
  ExitListing,
  ExitOrder,
  ExitReplaced,
  ExitSet,
  ListedExit,
} from "../bots/exit-book.js";
import type {
  ChainExchange,
  ChainFill,
  ChainLayout,
  ChainMarket,
  ChainMarketStatus,
  ChainOracleHealth,
  ChainOrder,
  ChainOrderType,
  ChainPrice,
  ChainSide,
  ChainStats,
  ChainTape,
  DepositTarget,
  KeyCheckpoint,
  PlaceCut,
  PlaceOutcome,
  PlaceStatus,
  PublicAddresses,
  RangeLiquidation,
  SeatRange,
  SeatView,
  SweepStop,
  Unsubscribe,
} from "./chain-types.js";
import { base58Of } from "./base58.js";
import { backedOffSockets } from "./bot-socket.js";
import { Session, connectionTo } from "./connections.js";
import type { Generation } from "./generation.js";
import type { NextLayoutCalls, OrderWithExits } from "./program-next-layout.js";
import {
  MAKER_NOT_LISTED_ERROR,
  ORDER_NOT_FOUND_ERROR,
  exitRefusalLabel,
  programErrorLabel,
  programRefusalText,
} from "./program-errors.js";
import { fetchWithin } from "./timeouts.js";
import { ProgramRefused, confirmedWithin, sendDepositAndConfirm } from "./transactions.js";

export type { OwnerMessageForm };
export const CLIENT_RELEASE = "@noirwire/orderbook 0.16.0";
/** How long an owner's signed action stays valid, on the rollup's clock. The program allows 120 seconds. */
const OWNER_ACTION_LIFETIME_SECONDS = 100;
/** The program's error number for "the exchange has opened its daily limit of new seats". */
export const DAILY_SEAT_LIMIT_ERROR = 6137;
/** The fee and insurance seats come first; traders sit from here up. */
export const FIRST_TRADER_SEAT = INSURANCE_SEAT + 1;

const ORDER_KEY_SEARCH_WINDOW = 4_096;
const ORDER_KEYS_PER_VIEW = 4;
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const LIQUIDATE_UP_TO_LOTS = 1_000_000_000n;
/** The most takeovers one range liquidation makes before it ends; the sweep carries on from where it stopped. */
const TAKEOVERS_PER_SWEEP = 4;
const SIGN_IN_TIMEOUT_MS = 10_000;
const NO_RESTING_EXPIRY = 0n;
/** How long a call the owner signs is waited for before its outcome counts as not known. */
const OWNER_CALL_CONFIRM_MS = 30_000;

/** What became of a call the owner signed: it ran, or the program refused it with this error number. */
type OwnerCalled = { ran: true } | { refused: number | null };

const sideOf = (code: number): ChainSide => (code === SIDE.bid ? "buy" : "sell");
const sideCode = (side: ChainSide): number => (side === "buy" ? SIDE.bid : SIDE.ask);

const ORDER_TYPE_CODE: Record<ChainOrderType, number> = {
  limit: ORDER_TYPE.limit,
  postOnly: ORDER_TYPE.postOnly,
  ioc: ORDER_TYPE.immediateOrCancel,
  market: ORDER_TYPE.market,
};

const placeStatusOf = (status: number, rested: bigint): PlaceStatus => {
  if (status === RESULT_STATUS.filled) return "filled";
  if (status === RESULT_STATUS.rested || rested > 0n) return "rested";
  if (status === RESULT_STATUS.refusedPostOnlyWouldMatch) return "refused";
  return "cancelled";
};

/** Why a range liquidation ended early, from the status its result records; null when it reached the end of its range. */
const sweepStopOf = (status: number): SweepStop | null => {
  if (status === 0) return null;
  if (status === LIQUIDATION_STATUS.stalePrice) return "stalePrice";
  if (status === LIQUIDATION_STATUS.liquidatorMarginInsufficient) {
    return "liquidatorMarginInsufficient";
  }
  if (status === LIQUIDATION_STATUS.liquidatorSlotsFull) return "liquidatorSlotsFull";
  return "unrecognised";
};

const NOTHING_PLACED = { filled: 0n, rested: 0n, sendToResultMs: 0 };
const EXPIRED: PlaceOutcome = { status: "expired", ...NOTHING_PLACED };

const cutOf = (status: number): PlaceCut | undefined => {
  if (status === RESULT_STATUS.remainderCancelledStepLimit) return "fillLimit";
  if (status === RESULT_STATUS.remainderCancelledWalkLimit) return "walkLimit";
  return undefined;
};

export const placedAs = (result: OrderResult, timing: Timing): PlaceOutcome => {
  const status = placeStatusOf(result.status, result.rested);
  const cutAt = status === "cancelled" ? cutOf(result.status) : undefined;
  return {
    status,
    ...(cutAt ? { cutAt } : {}),
    filled: result.filled,
    ...(result.filled > 0n ? { filledNotional: result.filledNotional, fee: result.fee } : {}),
    rested: result.rested,
    ...(result.rested > 0n ? { orderSeq: result.orderSeq } : {}),
    sendToResultMs: timing.resultAt - timing.sentAt,
  };
};

const exitSpecOf = (exit: ExitOrder): ExitSpec => ({
  kind: exit.kind === "takeProfit" ? EXIT_KIND.takeProfit : EXIT_KIND.stopLoss,
  flags: exit.whole ? EXIT_WHOLE : 0,
  ...(exit.shareBps === undefined ? {} : { shareBps: exit.shareBps }),
  ...(exit.lots === undefined ? {} : { size: exit.lots }),
  trigger: exit.trigger,
  secret: randomSecret(),
});

/**
 * What became of each of the `count` exits an order carried, from the results its view holds:
 * the order writes one a spec after its own, in the order given. Absent when the view no longer
 * holds them all.
 */
const exitSetsOf = (view: View, clientOrderId: bigint, count: number): ExitSet[] | undefined => {
  const sets = view.results
    .filter(
      (result) =>
        result.clientOrderId === clientOrderId && result.kind === TRIGGER_RESULT_KIND.setTrigger,
    )
    .reverse()
    .map((result): ExitSet =>
      result.status === RESULT_STATUS.refused
        ? { handle: null, refused: exitRefusalLabel(result.code) }
        : { handle: result.orderSeq === 0n ? null : result.orderSeq },
    );
  return sets.length === count ? sets : undefined;
};

const listedExitOf = (line: ExitLine): ListedExit => ({
  handle: line.handle,
  kind: line.kind === EXIT_KIND.takeProfit ? "takeProfit" : "stopLoss",
  trigger: line.trigger,
  shareBps: line.shareBps,
  whole: (line.flags & EXIT_VIEW_FLAG.whole) !== 0,
  parentDone: (line.flags & EXIT_VIEW_FLAG.parentDone) !== 0,
  lots: line.lots,
  executed: line.executed,
  cum: line.cum,
});

/** The seat's position on `marketId` in lots as view bytes `data` hold it: in one of its slots, or in the pool. */
const positionOf = (data: Uint8Array, marketId: number): bigint => {
  const held = decodeView(data).snapshot.seat.positions.find(
    (position) => position.marketId === marketId,
  );
  if (held) return held.base;
  const pooled = viewOverflow(data).position;
  return pooled?.marketId === marketId ? pooled.base : 0n;
};

const chainFillOf = (fill: TapeFill): ChainFill => ({
  sequence: fill.fillSeq,
  price: fill.price,
  size: fill.size,
  timeSeconds: Number(fill.time),
  takerSide: sideOf(fill.takerSide),
  makerReceipt: fill.makerReceipt,
  takerReceipt: fill.takerReceipt,
});

const tapeFillOf = (fill: ChainFill): TapeFill => ({
  fillSeq: fill.sequence,
  price: fill.price,
  size: fill.size,
  time: BigInt(fill.timeSeconds),
  makerReceipt: fill.makerReceipt,
  takerReceipt: fill.takerReceipt,
  takerSide: sideCode(fill.takerSide),
});

const chainTapeOf = (tape: Tape): ChainTape => ({
  lastSequence: tape.lastFillSeq,
  fills: tape.fills.map(chainFillOf),
});

const chainPriceOf = (feed: PriceFeed): ChainPrice => ({
  price: feed.price,
  publishTimeSeconds: Number(feed.publishTime),
});

const MARKET_STATUS_OF: Record<number, ChainMarketStatus> = {
  [MARKET_STATUS.active]: "active",
  [MARKET_STATUS.paused]: "paused",
  [MARKET_STATUS.reduceOnly]: "reduceOnly",
};

const ORACLE_HEALTH_OF: Record<number, ChainOracleHealth> = {
  [ORACLE_HEALTH.healthy]: "healthy",
  [ORACLE_HEALTH.dislocated]: "dislocated",
  [ORACLE_HEALTH.settling]: "settling",
};

/** A status this release does not know is taken as the strictest: no new exposure. */
const chainMarketOf = (params: MarketParams): ChainMarket => ({
  marketId: params.marketId,
  kind: params.kind === MARKET_KIND.perp ? "perp" : "spot",
  tick: params.tick,
  baseLot: params.baseLot,
  minNotional: params.minNotional,
  bandBps: params.bandBps,
  initialMarginBps: params.imBps,
  maxMoveBps: params.maxMoveBps,
  maxPriceAgeSeconds: Number(params.maxPriceAge),
  fundingIntervalSeconds: Number(params.fundingInterval),
  baseToken: params.baseToken,
  quoteToken: params.quoteToken,
  positionCap: params.positionCap,
  status: MARKET_STATUS_OF[params.status] ?? "paused",
  oracleHealth: ORACLE_HEALTH_OF[params.oracleHealth] ?? "dislocated",
});

/** Whether a paused market's extension holds the settlement price the exchange is closing it at. */
export const isWindingDown = (extensionData: Uint8Array | null | undefined): boolean =>
  extensionData !== null &&
  extensionData !== undefined &&
  decodeMarketExt(extensionData).windDown.price > 0n;

const chainExchangeOf = (exchange: Exchange): ChainExchange => ({
  paused: exchange.paused,
  quoteGuardOkUntilSeconds: exchange.quote.account.equals(PublicKey.default)
    ? null
    : Number(exchange.quote.okUntil),
  maxSeatsPerDay: exchange.maxSeatsPerDay,
  seatCapacity: exchange.seatCapacity,
  layout: exchange.layout === EXCHANGE_LAYOUT_NEXT ? "next" : "current",
});

const chainStatsOf = ({ orders, fills, openInterest }: Stats): ChainStats => ({
  orders,
  fills,
  openInterest,
});

const seatViewOf = (view: View): SeatView => ({
  seat: view.seat,
  collateral: view.snapshot.seat.collateral,
  spot: view.snapshot.seat.spot.map((balance) => ({ ...balance })),
  perp: view.snapshot.seat.positions.map(({ marketId, base, quote }) => ({
    marketId,
    base,
    quote,
  })),
  ordersMarketId: view.snapshot.marketId,
  orders: view.snapshot.orders.map((order) => ({
    side: sideOf(order.side),
    price: order.price,
    remaining: order.remaining,
    sequence: order.sequence,
  })),
});

const signerOf = (key: Keypair) => {
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, key.secretKey.subarray(0, 32)]),
    format: "der",
    type: "pkcs8",
  });
  return async (message: Uint8Array) => new Uint8Array(sign(null, message, privateKey));
};

/**
 * The endpoint's sign-in: a challenge, signed by the key, exchanged for a
 * token. It is the order book client's own sign-in written out so that its
 * two requests go through a fetch the generation can abort: a sign-in under
 * way when the service goes to sleep sends nothing more.
 */
const signInTo = async (rpcUrl: string, key: Keypair, life?: Generation): Promise<string> => {
  const send = fetchWithin(SIGN_IN_TIMEOUT_MS, undefined, life);
  const pubkey = key.publicKey.toString();
  const challengeResponse = await send(
    `${rpcUrl}/auth/challenge?${new URLSearchParams({ pubkey })}`,
  );
  const { challenge } = (await challengeResponse.json()) as { challenge?: unknown };
  if (typeof challenge !== "string" || challenge.length === 0) {
    throw new Error("sign-in: no challenge received");
  }
  const signature = await signerOf(key)(new Uint8Array(Buffer.from(challenge, "utf-8")));
  const loginResponse = await send(`${rpcUrl}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pubkey, challenge, signature: base58Of(signature) }),
  });
  const { token } = (await loginResponse.json()) as { token?: unknown };
  if (loginResponse.status !== 200 || typeof token !== "string" || token.length === 0) {
    throw new Error("sign-in: the endpoint did not accept the signature");
  }
  return token;
};

/** Signs `key` in to the private endpoint. The query filter accepts sends only from a signed-in caller. */
export const signedInConnection = async (
  rpcUrl: string,
  key: Keypair,
  life?: Generation,
  hangWhenEnded = false,
): Promise<Connection> => {
  const token = await signInTo(rpcUrl, key, life);
  return connectionTo(
    `${rpcUrl}?token=${token}`,
    `${websocketUrl(rpcUrl)}?token=${token}`,
    life,
    hangWhenEnded,
  );
};

/** A key's session; each connection it opens belongs to the generation `life` names at that moment. */
export const signedInSession = (
  rpcUrl: string,
  key: Keypair,
  life: () => Generation | undefined,
): Session => new Session(() => signedInConnection(rpcUrl, key, life()));

export const newOrderSecret = (): Uint8Array => randomSecret();

/** A trader's order keys all follow from this seed, which follows from its owner key alone. */
const orderKeySeedOf = (owner: Keypair): Uint8Array =>
  new Uint8Array(
    createHash("sha256")
      .update("noirwire-sim/order-key-seed/v1")
      .update(owner.secretKey.subarray(0, 32))
      .digest(),
  );

/** The four public order keys a new trader's view is opened with. */
export const firstOrderKeys = (owner: Keypair): PublicKey[] =>
  OrderKeyManager.fresh(orderKeySeedOf(owner)).publicKeys;

/** Which side of `fill`, if any, was an order placed with one of `secrets`. */
export const fillRoles = (
  fill: ChainFill,
  secrets: Uint8Array[],
): { maker: boolean; taker: boolean } => {
  const own = ownFills([tapeFillOf(fill)], secrets);
  return {
    maker: own.some((entry) => entry.role === "maker"),
    taker: own.some((entry) => entry.role === "taker"),
  };
};

/** A deployed token as a deposit names it: its mint and the nonce of its custody authority. */
export interface CustodyTokenRef {
  mint: string;
  /** Decimal text, as the deployment description records it. */
  custodyNonce: string;
}

export const custodyTokenOf = ({ mint, custodyNonce }: CustodyTokenRef) => ({
  mint: new PublicKey(mint),
  custodyNonce: BigInt(custodyNonce),
});

export interface OpenAndFundRequest {
  gate: PublicKey;
  faucet: PublicKey;
  owner: PublicKey;
  orderKeys: PublicKey[];
  token: CustodyTokenRef;
  amount: bigint;
  /** The layout the exchange is on, whose calls the seat is opened and funded with. */
  layout: ChainLayout;
}

export const NO_ROOT_RECORD_ERROR = "the exchange has no root record: it is not on the next layout";

/** A seat that signs with the next layout's calls is on the next layout. */
const layoutOf = (calls: NextLayoutCalls | undefined): ChainLayout => (calls ? "next" : "current");

export class Program {
  readonly programId: PublicKey;
  private readonly instructions: Instructions;
  private readonly nextCalls: InstructionsV4;

  /**
   * `sleep` and `say` are what a key reset waits and reports with; tests replace them so a
   * reset does not take a real cooldown.
   */
  constructor(
    programId: string,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
    private readonly say: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
  ) {
    this.programId = new PublicKey(programId);
    this.instructions = new Instructions(this.programId);
    this.nextCalls = new InstructionsV4(this.programId);
  }

  /** What opens a seat and replaces its order keys on `layout`. */
  private seatCalls(layout: ChainLayout): Instructions | InstructionsV4 {
    return layout === "next" ? this.nextCalls : this.instructions;
  }

  /** Refuses in plain words to send the next layout's calls while the exchange is not on it, which the program would refuse with a bare error number. */
  private async requireNextLayout(connection: Connection): Promise<void> {
    if ((await this.exchange(connection)).layout !== "next") {
      throw new Error(
        "the exchange is not on its next layout yet, which HOUSE_MAKER_PROGRAM_LAYOUT=1 needs",
      );
    }
  }

  /** Whether the root record has the shared pool on, so that a call moving collateral names the seat's principal. */
  private async poolIsOn(connection: Connection): Promise<boolean> {
    const root = await connection.getAccountInfo(this.nextCalls.next.root4);
    if (!root) throw new Error(NO_ROOT_RECORD_ERROR);
    return decodeRoot4(root.data).homePages === HOME_PAGES_ON;
  }

  /**
   * Indices 0 to 3 of the owner's seed are the busiest keys of the pool, so an instruction one of
   * them signed in the last cooldown could still run once they are live again. A reset therefore
   * waits one cooldown, counted from the moment it was decided, before it sends anything.
   */
  private async waitOutCooldown(owner: Keypair): Promise<void> {
    this.say(
      `sim-noirwire: resetting the order keys of ${owner.publicKey.toBase58()}; ` +
        `trading resumes in about ${Math.round(REUSE_COOLDOWN_MS / 1000)} s`,
    );
    await this.sleep(REUSE_COOLDOWN_MS);
  }

  private reader(connection: Connection): MarketReader {
    return new MarketReader(connection, this.programId);
  }

  /** The rollup's own clock, in unix seconds. */
  clockSeconds(connection: Connection): Promise<number> {
    return clockOf(connection);
  }

  /** The public addresses the program derives: the exchange, the stats and one market's accounts. */
  publicAddresses(marketId: number): PublicAddresses {
    const { addresses } = this.instructions;
    return {
      exchange: addresses.exchange.toBase58(),
      stats: addresses.stats.toBase58(),
      market: addresses.market(marketId).toBase58(),
      tape: addresses.tape(marketId).toBase58(),
      priceFeed: addresses.priceFeed(marketId).toBase58(),
    };
  }

  async market(connection: Connection, marketId: number): Promise<ChainMarket> {
    const account = await connection.getAccountInfo(this.instructions.addresses.market(marketId));
    if (!account) throw new Error(`market ${marketId} is not on this network`);
    const market = chainMarketOf(decodeMarket(account.data).params);
    if (market.status !== "paused") return market;
    const extension = await connection.getAccountInfo(marketExtAddress(this.programId, marketId));
    return isWindingDown(extension?.data) ? { ...market, status: "windingDown" } : market;
  }

  async exchange(connection: Connection): Promise<ChainExchange> {
    const account = await connection.getAccountInfo(this.instructions.addresses.exchange);
    if (!account) throw new Error("the exchange is not on this network");
    return chainExchangeOf(decodeExchange(account.data));
  }

  subscribeMarket(
    connection: Connection,
    marketId: number,
    onChange: (market: ChainMarket) => void,
  ): Unsubscribe {
    return this.subscribeAccount(connection, this.instructions.addresses.market(marketId), (data) =>
      onChange(chainMarketOf(decodeMarket(data).params)),
    );
  }

  subscribeExchange(
    connection: Connection,
    onChange: (exchange: ChainExchange) => void,
  ): Unsubscribe {
    return this.subscribeAccount(connection, this.instructions.addresses.exchange, (data) =>
      onChange(chainExchangeOf(decodeExchange(data))),
    );
  }

  private subscribeAccount(
    connection: Connection,
    address: PublicKey,
    onChange: (data: Uint8Array) => void,
  ): Unsubscribe {
    const id = connection.onAccountChange(address, (account) => onChange(account.data), {
      commitment: "confirmed",
    });
    return () => connection.removeAccountChangeListener(id);
  }

  async price(connection: Connection, marketId: number): Promise<ChainPrice> {
    return chainPriceOf(await this.reader(connection).priceFeed(marketId));
  }

  async tape(connection: Connection, marketId: number): Promise<ChainTape> {
    return chainTapeOf(await this.reader(connection).tape(marketId));
  }

  async stats(connection: Connection): Promise<ChainStats> {
    return chainStatsOf(await this.reader(connection).stats());
  }

  subscribeTape(
    connection: Connection,
    marketId: number,
    onChange: (tape: ChainTape) => void,
  ): Unsubscribe {
    return this.reader(connection).subscribeTape(marketId, (tape) => onChange(chainTapeOf(tape)));
  }

  subscribePrice(
    connection: Connection,
    marketId: number,
    onChange: (price: ChainPrice) => void,
  ): Unsubscribe {
    return this.reader(connection).subscribePriceFeed(marketId, (feed) =>
      onChange(chainPriceOf(feed)),
    );
  }

  subscribeStats(connection: Connection, onChange: (stats: ChainStats) => void): Unsubscribe {
    return this.reader(connection).subscribeStats((stats) => onChange(chainStatsOf(stats)));
  }

  /**
   * Credits the seat of `owner` from the faucet. The program finds the seat through the owner's
   * view. A seat that signs with `calls` is funded with the next layout's deposit.
   */
  async deposit(
    connection: Connection,
    faucet: Keypair,
    token: CustodyTokenRef,
    owner: string,
    target: DepositTarget,
    amount: bigint,
    calls?: NextLayoutCalls,
  ): Promise<string> {
    if (calls) await this.requireNextLayout(connection);
    const latest = await connection.getLatestBlockhash("confirmed");
    const transaction = new Transaction({ feePayer: faucet.publicKey, ...latest }).add(
      await this.depositInstruction(connection, layoutOf(calls), {
        faucet: faucet.publicKey,
        token,
        owner: new PublicKey(owner),
        target,
        amount,
      }),
    );
    transaction.sign(faucet);
    return sendDepositAndConfirm(connection, transaction);
  }

  /** On the next layout a collateral deposit names the seat's principal while the pool is on, which `connection` reads. */
  private async depositInstruction(
    connection: Connection,
    layout: ChainLayout,
    deposit: {
      faucet: PublicKey;
      token: CustodyTokenRef;
      owner: PublicKey;
      target: DepositTarget;
      amount: bigint;
    },
  ): Promise<TransactionInstruction> {
    const { faucet, token, owner, target, amount } = deposit;
    const custodyToken = custodyTokenOf(token);
    const from = associatedTokenAddress(faucet, custodyToken.mint);
    const asset =
      target === "collateral" ? { collateral: true as const } : { spot: target.spotToken };
    if (layout === "current") {
      return this.instructions.deposit(faucet, from, custodyToken, owner, asset, amount);
    }
    const principal = target === "collateral" && (await this.poolIsOn(connection));
    return this.nextCalls.deposit(faucet, from, custodyToken, owner, asset, amount, principal);
  }

  /**
   * One transaction that opens a seat for `owner` and credits it from the
   * faucet, so the two happen together or not at all. It carries no signature yet.
   */
  async openAndFundTransaction(
    connection: Connection,
    request: OpenAndFundRequest,
  ): Promise<Transaction> {
    const { gate, faucet, owner, orderKeys, token, amount, layout } = request;
    const latest = await connection.getLatestBlockhash("confirmed");
    return new Transaction({ feePayer: gate, ...latest }).add(
      this.seatCalls(layout).openTrader(gate, owner, orderKeys),
      await this.depositInstruction(connection, layout, {
        faucet,
        token,
        owner,
        target: "collateral",
        amount,
      }),
    );
  }

  /**
   * One transaction that opens a seat for `owner` and nothing else, with the
   * gate paying. It carries no signature yet: the owner's and the gate's come later.
   */
  async openTransaction(
    connection: Connection,
    request: Pick<OpenAndFundRequest, "gate" | "owner" | "orderKeys" | "layout">,
  ): Promise<Transaction> {
    const { gate, owner, orderKeys, layout } = request;
    const latest = await connection.getLatestBlockhash("confirmed");
    return new Transaction({ feePayer: gate, ...latest }).add(
      this.seatCalls(layout).openTrader(gate, owner, orderKeys),
    );
  }

  /** The unix time, on the rollup's clock, an owner action prepared now expires at. */
  ownerExpiryFrom(rollupClockSeconds: number): number {
    return Number(ownerExpiry(rollupClockSeconds, OWNER_ACTION_LIFETIME_SECONDS));
  }

  /** The text an owner signs to open a seat with these order keys, until `expiresAt`. */
  openMessage(owner: PublicKey, orderKeys: PublicKey[], expiresAt: number): Uint8Array {
    return ownerActionMessage("open", this.programId, owner, orderKeys, BigInt(expiresAt));
  }

  /** How the owner signed `message` (as plain text or in an off-chain envelope, with or without this program's id in its header), or null if `signature` is not theirs. */
  ownerSignatureForm(
    message: Uint8Array,
    signature: Uint8Array,
    owner: PublicKey,
  ): OwnerMessageForm | null {
    return verifyOwnerSignature(message, signature, owner, this.programId);
  }

  /**
   * The whole `open_trader_signed` transaction, signed by the gate alone, which also pays:
   * the owner's proof first and then the open, `open_trader_signed_v4` on the next layout.
   * `lastValidBlockHeight` is the last block at which it can still land, and `signature` its
   * id on the chain, in base58.
   */
  async openSignedTransaction(
    connection: Connection,
    request: {
      gate: Keypair;
      owner: PublicKey;
      orderKeys: PublicKey[];
      expiresAt: number;
      signature: Uint8Array;
      form: OwnerMessageForm;
      layout: ChainLayout;
    },
  ): Promise<{ raw: Buffer; signature: string; lastValidBlockHeight: number }> {
    const { gate, owner, orderKeys, signature, form, layout } = request;
    const expiresAt = BigInt(request.expiresAt);
    const blockhash = await connection.getLatestBlockhash("confirmed");
    const built =
      layout === "next"
        ? await signed(
            connection,
            [
              this.instructions.openTraderProof(owner, orderKeys, expiresAt, signature, form),
              this.nextCalls.openTraderSigned(gate.publicKey, owner, orderKeys, expiresAt),
            ],
            gate,
            [],
            blockhash,
          )
        : await openSignedTransaction(
            connection,
            this.instructions,
            gate,
            { owner, orderKeys, expiresAt, signature, form },
            blockhash,
          );
    return {
      raw: built.raw,
      signature: base58Of(Buffer.from(built.signature, "base64")),
      lastValidBlockHeight: blockhash.lastValidBlockHeight,
    };
  }

  /**
   * A trader whose owner key this process holds and whose seat exists, or
   * null when it has none. Its order keys are picked up from `checkpoint`.
   *
   * Without a checkpoint, or when the keys moved further than it reaches,
   * `keyReset` decides. "replace" (the default) sends an owner-signed
   * `set_order_keys` that puts the first four keys of the derivation in all
   * four slots. That call is unconditional on chain, so any process holding
   * the owner key can take the keys back with it, which is why "refuse"
   * exists: it throws `KeyCheckpointRequired` and sends nothing. The one
   * case "refuse" lets through is a view that already holds exactly the first
   * four keys, where nothing has moved and nothing needs to be sent. A seat that signs with
   * `calls` is on the next layout and is sent that layout's `set_order_keys_v4`.
   */
  async ownTrader(
    rpcUrl: string,
    owner: Keypair,
    checkpoint?: KeyCheckpoint,
    life?: Generation,
    keyReset: KeyReset = "replace",
    calls?: NextLayoutCalls,
  ): Promise<ProgramTrader | null> {
    const connection = await this.ownerConnection(rpcUrl, owner, life);
    const account = await connection.getAccountInfo(
      this.instructions.addresses.view(owner.publicKey),
    );
    if (!account) return null;
    const seed = orderKeySeedOf(owner);
    let keys = checkpoint ? restoredKeys(seed, account.data, checkpoint) : null;
    if (!keys) {
      const first = OrderKeyManager.fresh(seed);
      if (viewHoldsKeys(account.data, first.publicKeys)) {
        keys = keysWithoutHistory(seed, account.data);
      } else if (keyReset === "refuse") {
        throw new KeyCheckpointRequired(owner.publicKey.toBase58(), checkpoint !== undefined);
      } else {
        await this.waitOutCooldown(owner);
        await this.sendNewOrderKeys(connection, owner, first, layoutOf(calls));
        keys = first;
      }
    }
    return new ProgramTrader(rpcUrl, owner, keys, this.programId, connection, life, calls);
  }

  /** A connection signed in as `owner`: the one place a trader's own sign-in happens, so a test can stand in for it. */
  protected ownerConnection(
    rpcUrl: string,
    owner: Keypair,
    life?: Generation,
  ): Promise<Connection> {
    return signedInConnection(rpcUrl, owner, life, true);
  }

  private async sendNewOrderKeys(
    connection: Connection,
    owner: Keypair,
    keys: OrderKeyManager,
    layout: ChainLayout,
  ): Promise<void> {
    if (layout === "next") await this.requireNextLayout(connection);
    await sendAndConfirm(
      connection,
      [this.seatCalls(layout).setOrderKeys(owner.publicKey, keys.publicKeys)],
      owner,
    );
  }

  /**
   * The deliberate reset: puts the first four keys of the derivation in all four slots, signed by
   * the owner, and returns where the keys then stand, to be saved as the checkpoint. Null when
   * the owner has no seat. Whoever else holds this owner key can undo it the same way, so it is
   * only ever run with every other instance stopped. A seat that signs with `calls` is reset
   * with the next layout's `set_order_keys_v4`.
   */
  async resetOrderKeys(
    rpcUrl: string,
    owner: Keypair,
    life?: Generation,
    calls?: NextLayoutCalls,
  ): Promise<KeyCheckpoint | null> {
    const connection = await this.ownerConnection(rpcUrl, owner, life);
    const account = await connection.getAccountInfo(
      this.instructions.addresses.view(owner.publicKey),
    );
    if (!account) return null;
    await this.waitOutCooldown(owner);
    const keys = OrderKeyManager.fresh(orderKeySeedOf(owner));
    await this.sendNewOrderKeys(connection, owner, keys, layoutOf(calls));
    return keys.checkpoint;
  }

  /**
   * As `ownTrader`, and opens the seat with the gate's signature when there is none. The gate is
   * reached only then: a seat that exists is picked up with the owner key alone, so a process
   * that holds no gate key (or whose gate sign-in is down) still finds its seat. A seat that
   * signs with `calls` is opened with the next layout's `open_trader_v4`.
   */
  async openOwnTrader(
    rpcUrl: string,
    owner: Keypair,
    gate: GateAccess | null,
    checkpoint?: KeyCheckpoint,
    life?: Generation,
    keyReset: KeyReset = "replace",
    calls?: NextLayoutCalls,
  ): Promise<ProgramTrader> {
    const existing = await this.ownTrader(rpcUrl, owner, checkpoint, life, keyReset, calls);
    if (existing) return existing;
    if (!gate) throw new SeatNotOpen(owner.publicKey.toBase58());
    const open = this.seatCalls(layoutOf(calls)).openTrader(
      gate.key.publicKey,
      owner.publicKey,
      firstOrderKeys(owner),
    );
    await gate.use(async (connection) => {
      if (calls) await this.requireNextLayout(connection);
      await sendAndConfirm(connection, [open], gate.key, [owner]);
    });
    return this.newTrader(rpcUrl, owner, life, calls);
  }

  /** A trader just opened with `firstOrderKeys(owner)`, before it sent anything. */
  async newTrader(
    rpcUrl: string,
    owner: Keypair,
    life?: Generation,
    calls?: NextLayoutCalls,
  ): Promise<ProgramTrader> {
    const connection = await signedInConnection(rpcUrl, owner, life, true);
    const keys = OrderKeyManager.fresh(orderKeySeedOf(owner));
    return new ProgramTrader(rpcUrl, owner, keys, this.programId, connection, life, calls);
  }
}

/** What to do with order keys that cannot be picked up from a checkpoint: send new ones, or stop. */
export type KeyReset = "replace" | "refuse";

/** What a process that may open seats uses of the gate: its key, and a connection signed in as it. */
export interface GateAccess {
  key: Keypair;
  use<T>(work: (connection: Connection) => Promise<T>): Promise<T>;
}

/**
 * The maker's seat exists but there is no usable record of where its order keys stand, and the
 * service is set not to replace them by itself. No wait cures it: an operator decides.
 */
export class KeyCheckpointRequired extends Error {
  constructor(
    readonly owner: string,
    readonly checkpointWasSaved: boolean,
  ) {
    super(
      `the seat of ${owner} exists, but ${
        checkpointWasSaved
          ? "its saved order key checkpoint no longer fits the keys on chain"
          : "there is no saved order key checkpoint for it"
      }. Refusing to start: replacing the order keys would let any other copy of this service holding the same owner key take them back. ` +
        "If this is the right data directory and no other instance is running, restore the checkpoint (the snapshot file in DATA_DIR) " +
        'or reset deliberately with "node dist/reset-order-keys.js" (it lists what it would do and asks for the owner address).',
    );
    this.name = "KeyCheckpointRequired";
  }
}

/** A seat is missing for a process that holds no gate key and so cannot open one. */
export class SeatNotOpen extends Error {
  constructor(readonly owner: string) {
    super(
      `the seat of ${owner} is not open, and this process holds no gate key to open it. ` +
        "Open it from the process that holds the gate key (the gate role or the combined service), then start this one again.",
    );
    this.name = "SeatNotOpen";
  }
}

/** Whether the view holds exactly these four order keys, in order. */
const viewHoldsKeys = (viewData: Buffer, keys: PublicKey[]): boolean => {
  try {
    const held = decodeView(viewData).orderKeys;
    return held.length === keys.length && held.every((key, at) => key.equals(keys[at]));
  } catch {
    return false;
  }
};

/** The saved checkpoints that are well formed, cooling included; a malformed one is dropped, which starts that bot from the fail-safe path. */
export const readKeyCheckpoints = (saved: unknown): Record<string, KeyCheckpoint> => {
  const kept: Record<string, KeyCheckpoint> = {};
  if (typeof saved !== "object" || saved === null) return kept;
  for (const [owner, value] of Object.entries(saved)) {
    const parsed = parseOrderKeyCheckpoint(value);
    if (parsed) kept[owner] = parsed;
  }
  return kept;
};

/**
 * Keys the view already holds with nothing known of the pool around them: a key above them may
 * have signed seconds ago, so the manager recovers for one cooldown before its first `take`.
 */
const keysWithoutHistory = (seed: Uint8Array, viewData: Buffer): OrderKeyManager =>
  OrderKeyManager.fromView(seed, decodeView(viewData), ORDER_KEYS_PER_VIEW);

/** Null when the view's keys are not where the checkpoint says, nor within reach of it. */
const restoredKeys = (
  seed: Uint8Array,
  viewData: Buffer,
  checkpoint: KeyCheckpoint,
): OrderKeyManager | null => {
  try {
    return OrderKeyManager.restore(seed, decodeView(viewData), checkpoint, ORDER_KEY_SEARCH_WINDOW);
  } catch {
    return null;
  }
};

const nativeSocket = globalSocket();
/**
 * What every bot's view subscription opens its websocket through, so that
 * all ten share one backoff when the endpoint refuses them. Kept, rather than
 * turning the subscription off (`push: false`), because without it each
 * order polls the view every 50 ms until its result shows.
 */
const BOT_VIEW_SOCKETS = nativeSocket && backedOffSockets(nativeSocket);

/** One trader: signs in as its owner, trades with order keys from a reused pool, reads its own view. */
export class ProgramTrader {
  private client: TraderClient;
  private signInAgain = false;
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();
  private unsettled: Promise<unknown> = Promise.resolve();
  /** Calls that may have signed and are under way, and calls whose outcome was unknown and not yet settled. */
  private signingCalls = 0;
  private unknownOutcomes = 0;

  /**
   * How many instructions the caller keeps in flight at once: one unless
   * set, four at most, since a view has four order key slots. With more than
   * one, an unknown outcome holds back only its own slot, which the client
   * keeps out of use until it settles.
   */
  inFlightLimit = 1;

  constructor(
    private readonly rpcUrl: string,
    private readonly owner: Keypair,
    private readonly keys: OrderKeyManager,
    private readonly programId: PublicKey,
    connection: Connection,
    /** The generation it was made for: once it ends the trader sends nothing and refuses every call. */
    private readonly life?: Generation,
    /** The builders the client signs with on the next layout: the house seat's shared orders, or an exit trader's orders and exits. */
    private readonly calls?: NextLayoutCalls,
  ) {
    this.client = this.clientOn(connection);
  }

  private clientOn(connection: Connection): TraderClient {
    return new TraderClient(
      connection,
      connection,
      this.owner.publicKey,
      this.keys,
      this.programId,
      {
        socket: BOT_VIEW_SOCKETS,
        instructions: this.calls,
        ...(this.calls ? { computeUnits: MAX_COMPUTE_UNITS } : {}),
      },
    );
  }

  /** The bytes of an account as the trader's own connection reads them, or null when there is none. */
  account(address: PublicKey): Promise<Buffer | null> {
    return this.run(
      async (client) => (await client.reader.getAccountInfo(address))?.data ?? null,
      false,
    );
  }

  /** The rollup's own clock, in unix seconds. */
  clockSeconds(): Promise<number> {
    return this.run((client) => clockOf(client.reader), false);
  }

  /**
   * Lets go of the websocket and the timer the client holds once it has made
   * a call, for good: the client starts both again on its next call, so a
   * closed trader refuses every later one. What the client still polls for,
   * a result or a quarantined order key, stops with its generation.
   */
  close(): void {
    this.closed = true;
    this.client.close();
  }

  get address(): string {
    return this.owner.publicKey.toBase58();
  }

  get checkpoint(): KeyCheckpoint {
    return this.keys.checkpoint;
  }

  /**
   * One instruction at a time per trader, and none while an earlier one's
   * outcome is still unknown: the instruction may run until the rollup's
   * clock passes its expiry.
   */
  private run<T>(operation: (client: TraderClient) => Promise<T>, signs = true): Promise<T> {
    if (this.inFlightLimit > 1) return this.runNow(operation, signs);
    const next = this.queue.then(() => this.unsettled).then(() => this.runNow(operation, signs));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private assertAlive(): void {
    if (this.closed) throw new Error("this trader was closed");
    if (this.life?.ended) throw new Error("this trader belongs to a generation that went to sleep");
  }

  /**
   * A failure on the wire signs in again before the next instruction. Only a
   * call that `signs` counts as one that may still land when the service
   * sleeps: a read that is cut short signed nothing, so its keys are free.
   */
  private async runNow<T>(
    operation: (client: TraderClient) => Promise<T>,
    signs: boolean,
  ): Promise<T> {
    this.assertAlive();
    if (this.signInAgain) {
      const connection = await signedInConnection(this.rpcUrl, this.owner, this.life, true);
      // The service may have gone to sleep while it signed in.
      this.assertAlive();
      // The old client holds a websocket on the old token: results are pushed over it.
      this.client.close();
      this.client = this.clientOn(connection);
      this.signInAgain = false;
    }
    if (signs) this.signingCalls += 1;
    try {
      return await operation(this.client);
    } catch (error) {
      const answered =
        error instanceof TransactionFailed ||
        error instanceof OrderInvalid ||
        error instanceof OrderKeysRecovering ||
        error instanceof OutcomeUnknown;
      if (!answered) this.signInAgain = true;
      throw error;
    } finally {
      if (signs) this.signingCalls -= 1;
    }
  }

  /**
   * Whether a call it signed may still land: one under way, or one whose
   * outcome was unknown and is not settled. The order key it holds is not
   * free until that call's expiry has passed.
   */
  get hasUnsettled(): boolean {
    return this.signingCalls > 0 || this.unknownOutcomes > 0;
  }

  /**
   * The result of a call other than an order, or null when the instruction
   * never ran. A call whose outcome the client could not tell in time is
   * waited for until it settles.
   */
  private async resultOf(call: Promise<OrderResult>): Promise<OrderResult | null> {
    try {
      return await call;
    } catch (error) {
      if (!(error instanceof OutcomeUnknown)) throw error;
      if (error.cause !== undefined) this.signInAgain = true;
      return error.settled;
    }
  }

  private unknownUntil(settled: Promise<PlaceOutcome>): PlaceOutcome {
    this.unknownOutcomes += 1;
    this.unsettled = settled.catch(() => undefined);
    void this.unsettled.then(() => (this.unknownOutcomes -= 1));
    return { status: "unknown", ...NOTHING_PLACED, settled };
  }

  view(): Promise<SeatView> {
    return this.run(async (client) => seatViewOf(await client.view()), false);
  }

  /**
   * The client names every perp market the exchange has in each order, for the margin check. The
   * exits an order carries reach the builder through the client untouched, so only a trader that
   * signs with `ExitTraderCalls` sends them.
   */
  place(marketId: number, order: ChainOrder): Promise<PlaceOutcome> {
    const exits = order.exits?.length ? order.exits.map(exitSpecOf) : undefined;
    const settledAs = (settled: Settled): PlaceOutcome => {
      if (settled.outcome === "expired") return EXPIRED;
      const outcome = placedAs(settled.result, settled);
      const sets = exits && exitSetsOf(settled.view, settled.clientOrderId, exits.length);
      return sets ? { ...outcome, exits: sets } : outcome;
    };
    return this.run(async (client): Promise<PlaceOutcome> => {
      const input: OrderWithExits = {
        side: sideCode(order.side),
        orderType: ORDER_TYPE_CODE[order.type],
        price: order.price,
        size: order.size,
        reduceOnly: order.reduceOnly,
        secret: order.secret,
        expiry:
          order.restingExpirySeconds === undefined
            ? NO_RESTING_EXPIRY
            : BigInt(order.restingExpirySeconds),
        ...(exits ? { exits } : {}),
      };
      const placed = await client.placeOrder(marketId, input);
      if (placed.outcome === "unknown") return this.unknownUntil(placed.settled.then(settledAs));
      return settledAs(placed);
    }).catch((error: unknown): PlaceOutcome => {
      if (error instanceof OutcomeUnknown) {
        if (error.cause !== undefined) this.signInAgain = true;
        return this.unknownUntil(
          error.settled.then((result) => (result ? placedAs(result, result) : EXPIRED)),
        );
      }
      if (error instanceof OrderKeysRecovering) return EXPIRED;
      if (error instanceof OrderInvalid) {
        return { status: "invalid", ...NOTHING_PLACED, reason: error.reason };
      }
      if (error instanceof TransactionFailed) {
        const { code } = error;
        const label = code === null ? "program error, unnumbered" : programErrorLabel(code);
        const plain = code === null ? null : programRefusalText(code);
        return {
          status: "failed",
          ...NOTHING_PLACED,
          reason:
            code === MAKER_NOT_LISTED_ERROR
              ? `${label}: the seat is not listed as a maker on this market`
              : plain === null
                ? label
                : `${label}: ${plain}`,
          programError: code ?? undefined,
        };
      }
      throw error;
    });
  }

  /**
   * Resolves to how many orders were cancelled, or null when the instruction
   * never ran. Throws when the program refused the transaction.
   */
  cancelAll(marketId: number): Promise<bigint | null> {
    return this.run(
      async (client) => (await this.resultOf(client.cancelAll(marketId)))?.cancelled ?? null,
    );
  }

  /**
   * Whether the resting order with sequence number `orderSeq` was cancelled: false when the
   * program no longer had the order (filled, expired or cancelled). Throws when the instruction
   * never ran, since the order may still stand, and when the program refused it for any other reason.
   */
  async cancelOrder(marketId: number, orderSeq: bigint): Promise<boolean> {
    const ended = await this.run(async (client) =>
      (await this.resultOf(client.cancelOrder(marketId, orderSeq))) === null
        ? "never ran"
        : "cancelled",
    ).catch((error: unknown) => {
      if (error instanceof TransactionFailed && error.code === ORDER_NOT_FOUND_ERROR) return "gone";
      throw error;
    });
    if (ended === "never ran")
      throw new Error("the cancel never ran, so the order may still stand");
    return ended === "cancelled";
  }

  /** Brings the view's seat copy up to date. False when the instruction never ran. */
  sync(marketId: number): Promise<boolean> {
    return this.run(async (client) => (await this.resultOf(client.syncView(marketId))) !== null);
  }

  /** The result of an exit call, which throws when it never ran: what the seat holds is then not known. */
  private async exitResultOf(call: Promise<OrderResult>, what: string): Promise<OrderResult> {
    const result = await this.resultOf(call);
    if (result === null) throw new Error(`${what} never ran`);
    return result;
  }

  /** The live exits of the seat's position on `marketId`, and the position, both as the listing wrote them into the view. */
  listExits(marketId: number): Promise<ExitListing> {
    return this.run(async (client) => {
      const listed = await client.listExits(marketId);
      const view = await client.reader.getAccountInfo(client.addresses.view(client.owner));
      if (!view) throw new Error("the seat's view is not readable");
      return { exits: listed.exits.map(listedExitOf), position: positionOf(view.data, marketId) };
    });
  }

  replaceExit(marketId: number, handle: bigint, exit: ExitOrder): Promise<ExitReplaced> {
    return this.run(async (client) => {
      const result = await this.exitResultOf(
        client.replaceExit(marketId, handle, exitSpecOf(exit)),
        `the replace of exit ${handle}`,
      );
      return result.status === RESULT_STATUS.refused
        ? { refused: exitRefusalLabel(result.code) }
        : { handle: result.orderSeq };
    });
  }

  /**
   * Whether exit `handle` on `marketId` was cancelled: false when the program refused, as it does
   * for a handle that names no exit. Only a trader that signs with `ExitTraderCalls` sends the
   * handle; the client's call carries it where the current layout's cancel carries a kind.
   */
  cancelExit(marketId: number, handle: bigint): Promise<boolean> {
    if (handle > BigInt(Number.MAX_SAFE_INTEGER)) {
      return Promise.reject(new Error(`exit handle ${handle} is too large to send`));
    }
    return this.run(async (client) => {
      const result = await this.exitResultOf(
        client.cancelTrigger(marketId, Number(handle)),
        `the cancel of exit ${handle}`,
      );
      return result.status !== RESULT_STATUS.refused && result.cancelled > 0n;
    });
  }

  /** Takes back every exit of the seat's position on `marketId`: how many went. */
  cancelExits(marketId: number): Promise<number> {
    return this.run(async (client) => {
      const result = await this.exitResultOf(client.cancelExits(marketId), "taking back the exits");
      return Number(result.cancelled);
    });
  }

  /**
   * Puts `marketId` in isolated margin when `isolated`, else back in cross, with the client's own
   * call. Throws when it never ran, and with `TransactionFailed` when the program refused it.
   */
  setMarginMode(marketId: number, isolated: boolean): Promise<OrderResult> {
    return this.run((client) =>
      this.exitResultOf(
        client.setMarginMode(marketId, isolated),
        `the margin mode switch on market ${marketId}`,
      ),
    );
  }

  /**
   * Moves `amount` from collateral into the isolated bucket of `marketId`, or out of it when
   * negative, with the client's own call: the result's `filled` is the bucket's cash after it.
   * Throws as `setMarginMode` does.
   */
  moveIsolated(marketId: number, amount: bigint): Promise<OrderResult> {
    return this.run((client) =>
      this.exitResultOf(
        client.moveIsolated(marketId, amount),
        `the move of isolated margin on market ${marketId}`,
      ),
    );
  }

  /**
   * Sends `instructions` on Solana, `payer` paying the fee, the owner signing beside it only when
   * `signers` lists it, and waits until they are confirmed. Throws when they fail or are not
   * confirmed in time.
   */
  async sendOnSolana(
    solana: Connection,
    { instructions, signers }: { instructions: TransactionInstruction[]; signers: PublicKey[] },
    payer: Keypair,
  ): Promise<void> {
    const ownerSigns = signers.some((signer) => signer.equals(this.owner.publicKey));
    await sendAndConfirm(solana, instructions, payer, ownerSigns ? [this.owner] : []);
  }

  /**
   * Sends one instruction the owner signs and pays for, and waits until it executed: a deposit
   * from or a withdrawal to the owner's wallet, and the vault's calls. A refusal by the program
   * resolves to its error number; a call whose outcome is not known in time throws.
   */
  ownerCall(build: (owner: PublicKey) => TransactionInstruction): Promise<OwnerCalled> {
    return this.run(async (client) => {
      const { raw } = await signed(client.connection, [build(this.owner.publicKey)], this.owner);
      const signature = await client.connection.sendRawTransaction(raw, { skipPreflight: true });
      try {
        await confirmedWithin(client.connection, signature, OWNER_CALL_CONFIRM_MS);
        return { ran: true } as const;
      } catch (error) {
        if (error instanceof ProgramRefused) return { refused: error.code };
        throw error;
      }
    }, false);
  }

  /**
   * Tries the seats of `range` for liquidation in one call, or null when the
   * instruction never ran. Nobody can read another seat, so this is blind: a
   * seat that is empty, healthy or without a position all answer the same.
   * `worstPrice` set to the mark accepts a liquidation in either direction:
   * below the mark from a long, above it from a short. The sweep ends early at
   * a stale price, at a takeover the liquidator's margin cannot carry, or at
   * one its four market slots cannot hold; `nextSeat` is then where it stopped.
   */
  liquidateRange(
    marketId: number,
    range: SeatRange,
    worstPrice: bigint,
  ): Promise<RangeLiquidation | null> {
    return this.run(async (client) => {
      const result = await this.resultOf(
        client.liquidateRange(marketId, {
          start: range.start,
          count: range.count,
          size: LIQUIDATE_UP_TO_LOTS,
          worstPrice,
          maxTakeovers: TAKEOVERS_PER_SWEEP,
        }),
      );
      if (result === null) return null;
      return {
        taken: result.code,
        nextSeat: Number(result.orderSeq),
        stopped: sweepStopOf(result.status),
      };
    }).catch((error: unknown) => {
      if (error instanceof TransactionFailed || error instanceof OrderKeysRecovering) return null;
      throw error;
    });
  }
}
