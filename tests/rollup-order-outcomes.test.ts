import { Keypair } from "@solana/web3.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MARKETS } from "../src/engine/markets.js";
import type { NewOrder } from "../src/engine/types.js";
import { ORDER_FOLLOW_UPS } from "../src/engine/venue-orders.js";
import type { ChainMarket, PlaceOutcome } from "../src/rollup/chain-types.js";
import { RollupMarket } from "../src/rollup/rollup-market.js";
import {
  RollupVenue,
  PLACE_DEADLINE_MS,
  type RollupVenueOptions,
  SETTLEMENT_DEADLINE_MS,
} from "../src/rollup/rollup-venue.js";
import { dollars } from "./helpers.js";

const fakeTrader = vi.hoisted(() => ({
  place: undefined as undefined | (() => Promise<unknown>),
  cancel: undefined as undefined | (() => Promise<unknown>),
  /** Answers a cancel of one order, by the sequence number it was named by. */
  cancelOne: undefined as undefined | ((orderSeq: bigint) => Promise<boolean>),
  failToOpen: false,
  /** Answers a range liquidation; null is a sweep that failed. */
  sweep: undefined as undefined | (() => Promise<unknown>),
  /** While set, opening the trader waits for it. */
  opening: undefined as undefined | Promise<void>,
  placed: 0,
  expiries: [] as (number | undefined)[],
  sizes: [] as bigint[],
}));

vi.mock("../src/rollup/bot-accounts.js", () => ({
  BotAccounts: class {
    count = 0;
    async trader() {
      if (fakeTrader.failToOpen) throw new Error("the trader could not be opened");
      await fakeTrader.opening;
      return {
        address: "owner",
        liquidateRange: () => fakeTrader.sweep?.(),
        cancelAll: () => fakeTrader.cancel?.(),
        cancelOrder: (_market: number, orderSeq: bigint) => fakeTrader.cancelOne?.(orderSeq),
        place: (_market: number, params: { restingExpirySeconds?: number; size: bigint }) => {
          fakeTrader.placed += 1;
          fakeTrader.expiries.push(params.restingExpirySeconds);
          fakeTrader.sizes.push(params.size);
          return fakeTrader.place?.();
        },
      };
    }
    allFunded() {
      return true;
    }
    retire() {}
    close() {}
  },
}));

const SOL_PERP: ChainMarket = {
  marketId: 0,
  kind: "perp",
  tick: 100n,
  baseLot: 1_000_000n,
  minNotional: 1_000_000n,
  bandBps: 400,
  initialMarginBps: 1_000,
  maxMoveBps: 250,
  maxPriceAgeSeconds: 10,
  fundingIntervalSeconds: 60,
  baseToken: 1,
  quoteToken: 0,
  positionCap: 1_000_000n,
  status: "active",
  oracleHealth: "healthy",
};

const TRADER = "bot:maker:NSOL-PERP";

const order = (over: Partial<NewOrder> = {}): NewOrder => ({
  market: "NSOL-PERP",
  side: "buy",
  type: "limit",
  price: dollars(150),
  size: dollars(2),
  expiresInSeconds: 30,
  ...over,
});

const venueWith = (handlerOverrides: Record<string, unknown> = {}) => {
  const market = new RollupMarket(MARKETS[0], SOL_PERP, 9);
  market.acceptPrice({ price: 150_000n, publishTimeSeconds: 1_000 });
  const options = {
    program: {},
    settings: {
      depositRpcUrl: "http://localhost:1",
      rollupRpcUrl: "http://localhost:1",
      rollupWsUrl: "ws://localhost:1",
      gate: Keypair.generate(),
      faucet: null,
    },
    markets: [MARKETS[0]],
    bots: [],
    recordedThrough: {},
    keyCheckpoints: {},
    handlers: {
      onFill: () => {},
      onPrice: () => {},
      onBotOrder: () => {},
      onBotOrderUnknown: () => {},
      onBotOrderSettled: () => {},
      onChainStats: () => {},
      onError: () => {},
      onRecovered: () => {},
      onUnreachable: () => {},
      ...handlerOverrides,
    },
  } as unknown as RollupVenueOptions;
  const Venue = RollupVenue as unknown as new (
    options: RollupVenueOptions,
    markets: RollupMarket[],
  ) => RollupVenue;
  const venue = new Venue(options, [market]);
  (venue as unknown as { exchange: unknown }).exchange = { seatCapacity: 1_000 };
  const secrets = () =>
    (venue as unknown as { secrets: { of(market: string): Uint8Array[] } }).secrets.of("NSOL-PERP");
  return { venue, secrets };
};

beforeEach(() => {
  fakeTrader.place = undefined;
  fakeTrader.failToOpen = false;
  fakeTrader.opening = undefined;
  fakeTrader.cancel = undefined;
  fakeTrader.placed = 0;
  fakeTrader.expiries = [];
  fakeTrader.sizes = [];
});

describe("the expiry of a resting order", () => {
  const rested = () =>
    Promise.resolve<PlaceOutcome>({
      status: "rested",
      filled: 0n,
      rested: 1n,
      sendToResultMs: 1,
    });

  it("is exactly the absolute time the caller recorded, however late the order is sent", async () => {
    const { venue } = venueWith();
    fakeTrader.place = rested;
    const recordedAtMs = Date.now() + 5_500;

    await venue.placeOrder(TRADER, order({ expiresInSeconds: 600, expiresAtMs: recordedAtMs }));

    expect(fakeTrader.expiries).toEqual([Math.floor(recordedAtMs / 1_000)]);
  });

  it.each([-5_000, 0, 1_000])(
    "is not sent when the absolute time is %i ms from now, and is no order of unknown outcome",
    async (offsetMs) => {
      const { venue } = venueWith();
      fakeTrader.place = rested;

      const result = await venue.placeOrder(
        TRADER,
        order({ expiresAtMs: Date.now() + offsetMs, expiresInSeconds: 30 }),
      );

      expect(fakeTrader.placed).toBe(0);
      expect(result.status).toBe("rejected");
      expect(result.outcomeUnknown).not.toBe(true);
    },
  );

  it("is sent when the absolute time is a few seconds away", async () => {
    const { venue } = venueWith();
    fakeTrader.place = rested;

    await venue.placeOrder(TRADER, order({ expiresAtMs: Date.now() + 3_000 }));

    expect(fakeTrader.placed).toBe(1);
  });

  it("still counts from the moment of sending when no absolute time is given", async () => {
    const { venue } = venueWith();
    fakeTrader.place = rested;
    const before = Math.floor(Date.now() / 1_000);

    await venue.placeOrder(TRADER, order({ expiresInSeconds: 30 }));

    expect(fakeTrader.expiries[0]).toBeGreaterThanOrEqual(before + 30);
  });
});

describe("a cancel that completes late", () => {
  it("ends only the orders that stood when it was issued, not a ladder placed after", async () => {
    const { venue, secrets } = venueWith();
    const book = venue as unknown as {
      secrets: { forgetEndedBefore(market: string, tapeReadAtMs: number): void };
    };
    const rested = () =>
      Promise.resolve<PlaceOutcome>({
        status: "rested",
        filled: 0n,
        rested: 1n,
        sendToResultMs: 1,
      });
    fakeTrader.place = rested;
    await venue.placeOrder(TRADER, order());

    let complete: (cancelled: bigint) => void = () => {};
    fakeTrader.cancel = () => new Promise<bigint>((resolve) => (complete = resolve));
    const cancelling = venue.cancelAll(TRADER, "NSOL-PERP");
    await Promise.resolve();
    await venue.placeOrder(TRADER, order());
    expect(secrets()).toHaveLength(2);

    complete(1n);
    await cancelling;
    book.secrets.forgetEndedBefore("NSOL-PERP", Date.now() + 20_000);

    expect(secrets()).toHaveLength(1);
  });
});

describe("cancelling one resting order", () => {
  const restedAs = (orderSeq: bigint) => () =>
    Promise.resolve<PlaceOutcome>({
      status: "rested",
      filled: 0n,
      rested: 1n,
      orderSeq,
      sendToResultMs: 1,
    });
  const forgetAll = (venue: unknown) =>
    (
      venue as { secrets: { forgetEndedBefore(market: string, tapeReadAtMs: number): void } }
    ).secrets.forgetEndedBefore("NSOL-PERP", Date.now() + 20_000);

  it("names the order by the sequence number the program gave it, and ends only that order", async () => {
    const { venue, secrets } = venueWith();
    fakeTrader.place = restedAs(41n);
    await venue.placeOrder(TRADER, order());
    fakeTrader.place = restedAs(42n);
    await venue.placeOrder(TRADER, order());
    const named: bigint[] = [];
    fakeTrader.cancelOne = async (orderSeq) => {
      named.push(orderSeq);
      return true;
    };

    expect(await venue.cancelOrder(TRADER, "NSOL-PERP", "41")).toBe(true);
    forgetAll(venue);

    expect(named).toEqual([41n]);
    expect(secrets()).toHaveLength(1);
  });

  it("counts an order the program no longer had as gone: its secret ends too", async () => {
    const { venue, secrets } = venueWith();
    fakeTrader.place = restedAs(41n);
    await venue.placeOrder(TRADER, order());
    fakeTrader.cancelOne = async () => false;

    expect(await venue.cancelOrder(TRADER, "NSOL-PERP", "41")).toBe(false);
    forgetAll(venue);

    expect(secrets()).toHaveLength(0);
  });

  it("keeps the secret of an order whose cancel failed, since the order may still fill", async () => {
    const { venue, secrets } = venueWith();
    fakeTrader.place = restedAs(41n);
    await venue.placeOrder(TRADER, order());
    fakeTrader.cancelOne = async () => {
      throw new Error("the cancel never ran, so the order may still stand");
    };

    await expect(venue.cancelOrder(TRADER, "NSOL-PERP", "41")).rejects.toThrow("never ran");
    forgetAll(venue);

    expect(secrets()).toHaveLength(1);
  });

  it("forgets the secret of an order nobody cancelled once it can no longer fill", async () => {
    const { venue, secrets } = venueWith();
    fakeTrader.place = restedAs(41n);
    await venue.placeOrder(TRADER, order({ expiresInSeconds: 30 }));
    const book = venue as unknown as {
      secrets: { forgetEndedBefore(market: string, tapeReadAtMs: number): void };
    };

    book.secrets.forgetEndedBefore("NSOL-PERP", Date.now() + 40_000);
    expect(secrets()).toHaveLength(1);

    book.secrets.forgetEndedBefore("NSOL-PERP", Date.now() + 100_000);
    expect(secrets()).toHaveLength(0);
  });
});

describe("an order the program never answers", () => {
  afterEach(() => vi.useRealTimers());

  it("is reported as unknown at the deadline, keeps its secret, and a late answer changes nothing", async () => {
    vi.useFakeTimers();
    const { venue, secrets } = venueWith();
    let answer: (outcome: PlaceOutcome) => void = () => {};
    fakeTrader.place = () => new Promise<PlaceOutcome>((resolve) => (answer = resolve));

    const placing = venue.placeOrder(TRADER, order());
    await vi.advanceTimersByTimeAsync(PLACE_DEADLINE_MS - 1);
    let settled = false;
    void placing.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await placing;

    expect(result).toMatchObject({ status: "rejected", outcomeUnknown: true });
    expect(result.reason).toContain("did not answer");
    expect(secrets()).toHaveLength(1);

    answer({ status: "rested", filled: 0n, rested: 1n, sendToResultMs: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(result.outcomeUnknown).toBe(true);
    expect(secrets()).toHaveLength(1);
  });

  it("counts as unsettled until the program's own answer or failure, not the deadline", async () => {
    vi.useFakeTimers();
    const { venue } = venueWith();
    let answer: (outcome: PlaceOutcome) => void = () => {};
    let fail: (error: Error) => void = () => {};
    fakeTrader.place = () => new Promise<PlaceOutcome>((resolve) => (answer = resolve));

    const first = venue.placeOrder(TRADER, order());
    await vi.advanceTimersByTimeAsync(PLACE_DEADLINE_MS);
    await first;
    expect(venue.unsettledPlaces(TRADER)).toBe(1);
    expect(venue.unsettledPlaces("bot:other")).toBe(0);

    answer({ status: "rested", filled: 0n, rested: 1n, sendToResultMs: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(venue.unsettledPlaces(TRADER)).toBe(0);

    fakeTrader.place = () => new Promise<PlaceOutcome>((_, reject) => (fail = reject));
    const second = venue.placeOrder(TRADER, order());
    await vi.advanceTimersByTimeAsync(PLACE_DEADLINE_MS);
    await second;
    expect(venue.unsettledPlaces(TRADER)).toBe(1);
    fail(new Error("the connection dropped"));
    await vi.advanceTimersByTimeAsync(0);
    expect(venue.unsettledPlaces(TRADER)).toBe(0);
  });

  it("is a clean rejection, and is never sent later, when the trader was still being opened", async () => {
    vi.useFakeTimers();
    const { venue } = venueWith();
    let opened: () => void = () => {};
    fakeTrader.opening = new Promise<void>((resolve) => (opened = resolve));
    fakeTrader.place = () =>
      Promise.resolve<PlaceOutcome>({
        status: "rested",
        filled: 0n,
        rested: 1n,
        sendToResultMs: 1,
      });

    const placing = venue.placeOrder(TRADER, order());
    await vi.advanceTimersByTimeAsync(PLACE_DEADLINE_MS);
    const result = await placing;
    expect(result.status).toBe("rejected");
    expect(result.outcomeUnknown).toBeUndefined();

    opened();
    await vi.advanceTimersByTimeAsync(0);
    expect(fakeTrader.placed).toBe(0);
  });
});

describe("what the rollup venue tells the maker about an order that may have been sent", () => {
  it("flags an exception after the order was handed to the program as an unknown outcome", async () => {
    const { venue, secrets } = venueWith();
    fakeTrader.place = () => Promise.reject(new Error("the connection dropped"));

    const result = await venue.placeOrder(TRADER, order());

    expect(result).toMatchObject({ status: "rejected", outcomeUnknown: true });
    expect(secrets()).toHaveLength(1);
  });

  it("keeps a clean rejection, with no flag, for a failure before anything was sent", async () => {
    const { venue } = venueWith();
    fakeTrader.failToOpen = true;

    const result = await venue.placeOrder(TRADER, order());

    expect(result.status).toBe("rejected");
    expect(result.outcomeUnknown).toBeUndefined();
  });

  it("carries an unknown outcome through when the settlement itself fails", async () => {
    const { venue, secrets } = venueWith();
    fakeTrader.place = () =>
      Promise.resolve<PlaceOutcome>({
        status: "unknown",
        filled: 0n,
        rested: 0n,
        sendToResultMs: 0,
        settled: Promise.reject(new Error("the rollup stopped answering")),
      });

    const result = await venue.placeOrder(TRADER, order());

    expect(result).toMatchObject({ status: "rejected", outcomeUnknown: true });
    expect(secrets()).toHaveLength(1);
  });

  it("stops waiting for a settlement that never comes and keeps the order unknown", async () => {
    vi.useFakeTimers();
    try {
      const { venue, secrets } = venueWith();
      fakeTrader.place = () =>
        Promise.resolve<PlaceOutcome>({
          status: "unknown",
          filled: 0n,
          rested: 0n,
          sendToResultMs: 0,
          settled: new Promise(() => {}),
        });

      const placing = venue.placeOrder(TRADER, order());
      await vi.advanceTimersByTimeAsync(SETTLEMENT_DEADLINE_MS);
      const result = await placing;

      expect(result).toMatchObject({ status: "rejected", outcomeUnknown: true });
      expect(secrets()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not flag an order the rollup's clock settled as expired", async () => {
    const { venue } = venueWith();
    const expired: PlaceOutcome = { status: "expired", filled: 0n, rested: 0n, sendToResultMs: 0 };
    fakeTrader.place = () =>
      Promise.resolve({ ...expired, status: "unknown", settled: Promise.resolve(expired) });

    const result = await venue.placeOrder(TRADER, order());

    expect(result.status).toBe("rejected");
    expect(result.outcomeUnknown).toBeUndefined();
  });
});

describe("a resting order without an expiry", () => {
  it("is refused before an order secret is registered", async () => {
    const { venue, secrets } = venueWith();

    const result = await venue.placeOrder(TRADER, order({ expiresInSeconds: undefined }));

    expect(result.status).toBe("rejected");
    expect(secrets()).toHaveLength(0);
  });
});

describe("the liquidator's sweep of a range of seats", () => {
  const LIQUIDATOR = "bot:liquidator";
  const sweepOf = (taken: number, nextSeat: number, stopped: string | null) => () =>
    Promise.resolve({ taken, nextSeat, stopped });

  const setup = () => {
    const onError = vi.fn();
    const onRecovered = vi.fn();
    const { venue } = venueWith({ onError, onRecovered });
    /** Takes the next range off the sweep and runs it on the liquidator. */
    const tick = async () => {
      const [target] = venue.nextLiquidationTargets(10);
      await venue.liquidate(LIQUIDATOR, target!, "NSOL-PERP");
      return target;
    };
    return { venue, tick, onError, onRecovered };
  };

  it("tries the same range again after a failed sweep, and says so once however often it fails", async () => {
    const { tick, onError } = setup();
    fakeTrader.sweep = () => Promise.resolve(null);

    const first = await tick();
    const second = await tick();
    const third = await tick();

    expect(first).toBe("seats:2:10");
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("moves on and says it recovered once a sweep gets through again", async () => {
    const { tick, onRecovered } = setup();
    fakeTrader.sweep = () => Promise.resolve(null);
    await tick();
    fakeTrader.sweep = sweepOf(0, 12, null);

    await tick();

    expect(onRecovered).toHaveBeenCalled();
    expect(await tick()).toBe("seats:12:10");
  });

  it.each(["liquidatorMarginInsufficient", "liquidatorSlotsFull", "unrecognised"])(
    "passes over the seat a sweep stopped on (%s), so it cannot wedge there",
    async (stopped) => {
      const { tick, onError } = setup();
      fakeTrader.sweep = sweepOf(0, 5, stopped);

      await tick();

      expect(onError).toHaveBeenCalledTimes(1);
      expect(await tick()).toBe("seats:6:10");
    },
  );

  it("starts again from the first seat after a stale price, and does not report it", async () => {
    const { tick, onError } = setup();
    fakeTrader.sweep = sweepOf(0, 2, "stalePrice");

    await tick();

    expect(onError).not.toHaveBeenCalled();
    expect(await tick()).toBe("seats:2:10");
  });

  it("carries on from where a sweep cut short by its takeover limit stopped, without calling it done", async () => {
    const { tick, onRecovered, onError } = setup();
    fakeTrader.sweep = sweepOf(4, 7, null);

    await tick();

    expect(onRecovered).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(await tick()).toBe("seats:7:10");
  });

  it("calls a sweep that reached the end of its range done", async () => {
    const { tick, onRecovered } = setup();
    fakeTrader.sweep = sweepOf(1, 12, null);

    await tick();

    expect(onRecovered).toHaveBeenCalledTimes(1);
  });
});

describe("an order the program cut at its fill limit", () => {
  /** What one lot of the test market is, in this service's size units. */
  const ONE_LOT = 1_000n;

  const taker = (over: Partial<NewOrder> = {}): NewOrder =>
    order({ type: "ioc", expiresInSeconds: undefined, ...over });

  const cutAfter = (filled: bigint, cutAt: "fillLimit" | "walkLimit"): PlaceOutcome => ({
    status: "cancelled",
    cutAt,
    filled,
    rested: 0n,
    sendToResultMs: 1,
  });

  const filledWith = (filled: bigint): PlaceOutcome => ({
    status: "filled",
    filled,
    rested: 0n,
    sendToResultMs: 1,
  });

  it.each(["fillLimit", "walkLimit"] as const)(
    "sends the rest as a follow-up order when it was cut at the %s",
    async (cutAt) => {
      const { venue } = venueWith();
      const answers: ((size: bigint) => PlaceOutcome)[] = [
        (size) => cutAfter(size / 4n, cutAt),
        (size) => filledWith(size),
      ];
      fakeTrader.place = () =>
        Promise.resolve(answers[fakeTrader.placed - 1]!(fakeTrader.sizes.at(-1)!));

      const result = await venue.placeOrder(TRADER, taker());

      const [whole, rest] = fakeTrader.sizes;
      expect(fakeTrader.placed).toBe(2);
      expect(rest).toBe(whole! - whole! / 4n);
      expect(result.status).toBe("filled");
      expect(result.filledSize).toBe(dollars(2));
      expect(result.remainingSize).toBe(0n);
    },
  );

  it("counts every cut as an ordinary outcome of the bot's order, not an error", async () => {
    const seen: PlaceOutcome[] = [];
    const errors: unknown[] = [];
    const { venue } = venueWith({
      onBotOrder: (_trader: string, outcome: PlaceOutcome) => seen.push(outcome),
      onError: (...error: unknown[]) => errors.push(error),
    });
    const answers: ((size: bigint) => PlaceOutcome)[] = [
      (size) => cutAfter(size / 2n, "fillLimit"),
      (size) => filledWith(size),
    ];
    fakeTrader.place = () =>
      Promise.resolve(answers[fakeTrader.placed - 1]!(fakeTrader.sizes.at(-1)!));

    await venue.placeOrder("bot:taker:NSOL-PERP", taker());

    expect(seen.map((outcome) => outcome.cutAt)).toEqual(["fillLimit", undefined]);
    expect(errors).toEqual([]);
  });

  it("gives up after a few follow-ups and reports what was filled as partly filled", async () => {
    const { venue } = venueWith();
    fakeTrader.place = () => Promise.resolve(cutAfter(1n, "fillLimit"));

    const result = await venue.placeOrder(TRADER, taker());

    expect(fakeTrader.placed).toBe(1 + ORDER_FOLLOW_UPS);
    expect(result.status).toBe("partiallyFilled");
    expect(result.filledSize).toBe(BigInt(1 + ORDER_FOLLOW_UPS) * ONE_LOT);
  });

  it("sends no follow-up when the cut order filled nothing", async () => {
    const { venue } = venueWith();
    fakeTrader.place = () => Promise.resolve(cutAfter(0n, "walkLimit"));

    const result = await venue.placeOrder(TRADER, taker());

    expect(fakeTrader.placed).toBe(1);
    expect(result.status).toBe("cancelled");
  });
});
